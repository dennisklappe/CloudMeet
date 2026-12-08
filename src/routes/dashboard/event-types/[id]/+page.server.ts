/**
 * Edit event type
 */

import { redirect, fail, error } from '@sveltejs/kit';
import type { PageServerLoad, Actions } from './$types';
import { getCurrentUser } from '$lib/server/auth';
import { validateLength, validateFields, MAX_LENGTHS } from '$lib/server/validation';
import { parseEventOverrides, parseGoogleCalendarIds, saveEventHours } from '$lib/server/event-overrides';

export const load: PageServerLoad = async (event) => {
	const userId = await getCurrentUser(event);

	if (!userId) {
		throw redirect(302, '/auth/login');
	}

	const db = event.platform?.env?.DB;
	if (!db) {
		throw error(500, 'Database not available');
	}

	const eventTypeId = event.params.id;

	// Get user info for calendar connection status and settings
	const user = await db
		.prepare('SELECT google_refresh_token, outlook_refresh_token, settings FROM users WHERE id = ?')
		.bind(userId)
		.first<{ google_refresh_token: string | null; outlook_refresh_token: string | null; settings: string | null }>();

	// Check if Microsoft OAuth is configured
	const outlookConfigured = !!(event.platform?.env?.MICROSOFT_CLIENT_ID && event.platform?.env?.MICROSOFT_CLIENT_SECRET);

	// Parse user settings for global calendar defaults
	let userSettings: {
		defaultAvailabilityCalendars?: 'google' | 'outlook' | 'both';
		defaultInviteCalendar?: 'google' | 'outlook';
	} = {};
	try {
		userSettings = user?.settings ? JSON.parse(user.settings) : {};
	} catch {
		userSettings = {};
	}

	// Get event type
	const eventType = await db
		.prepare(
			`SELECT id, name, slug, duration_minutes as duration, description, is_active, cover_image,
				availability_calendars, invite_calendar, buffer_minutes, min_notice_minutes, max_advance_days, google_calendar_ids
			FROM event_types
			WHERE id = ? AND user_id = ?`
		)
		.bind(eventTypeId, userId)
		.first<{
			id: string;
			name: string;
			slug: string;
			duration: number;
			description: string;
			is_active: number;
			cover_image: string | null;
			availability_calendars: string | null;
			invite_calendar: string | null;
			buffer_minutes: number | null;
			min_notice_minutes: number | null;
			max_advance_days: number | null;
			google_calendar_ids: string | null;
		}>();

	if (!eventType) {
		throw error(404, 'Event type not found');
	}

	const customHours = await db
		.prepare(
			`SELECT day_of_week, start_time, end_time FROM availability_rules
			WHERE user_id = ? AND event_type_id = ? AND is_active = 1
			ORDER BY day_of_week, start_time`
		)
		.bind(userId, eventTypeId)
		.all<{ day_of_week: number; start_time: string; end_time: string }>();

	return {
		eventType,
		customHours: customHours.results ?? [],
		googleCalendarIds: parseGoogleCalendarIds(eventType.google_calendar_ids),
		googleConnected: !!user?.google_refresh_token,
		outlookConnected: !!user?.outlook_refresh_token,
		outlookConfigured,
		defaultAvailabilityCalendars: userSettings.defaultAvailabilityCalendars,
		defaultInviteCalendar: userSettings.defaultInviteCalendar
	};
};

export const actions: Actions = {
	default: async (event) => {
		const userId = await getCurrentUser(event);

		if (!userId) {
			throw redirect(302, '/auth/login');
		}

		const db = event.platform?.env?.DB;
		if (!db) {
			return fail(500, { error: 'Database not available' });
		}

		const eventTypeId = event.params.id;

		// Verify ownership
		const existing = await db
			.prepare('SELECT id FROM event_types WHERE id = ? AND user_id = ?')
			.bind(eventTypeId, userId)
			.first();

		if (!existing) {
			return fail(404, { error: 'Event type not found' });
		}

		const formData = await event.request.formData();
		const name = formData.get('name');
		const slug = formData.get('slug');
		const duration = formData.get('duration');
		const description = formData.get('description') || '';
		const isActive = formData.get('is_active') === 'on';
		const coverImage = formData.get('cover_image') || null;
		const overrideCalendarSettings = formData.get('override_calendar_settings') === 'on';
		// Only use custom values if override is enabled, otherwise null (use global)
		const availabilityCalendars = overrideCalendarSettings ? (formData.get('availability_calendars') || 'both') : null;
		const inviteCalendar = overrideCalendarSettings ? (formData.get('invite_calendar') || 'google') : null;

		if (!name || !slug || !duration) {
			return fail(400, { error: 'Missing required fields' });
		}

		const overrides = parseEventOverrides(formData);
		if ('error' in overrides) {
			return fail(400, { error: overrides.error });
		}

		// Validate input lengths
		const lengthError = validateFields([
			validateLength(name.toString(), 'Name', MAX_LENGTHS.name, true),
			validateLength(slug.toString(), 'Slug', MAX_LENGTHS.slug, true),
			validateLength(description.toString(), 'Description', MAX_LENGTHS.description, false)
		]);
		if (lengthError) {
			return fail(400, { error: lengthError });
		}

		// Validate slug is URL-safe
		const slugStr = slug.toString().toLowerCase();
		if (!/^[a-z0-9-]+$/.test(slugStr)) {
			return fail(400, {
				error: 'Slug can only contain lowercase letters, numbers, and hyphens'
			});
		}

		try {
			// Check if slug already exists for this user (excluding current event type)
			const slugExists = await db
				.prepare('SELECT id FROM event_types WHERE user_id = ? AND slug = ? AND id != ?')
				.bind(userId, slugStr, eventTypeId)
				.first();

			if (slugExists) {
				return fail(400, { error: 'An event type with this slug already exists' });
			}

			// Update event type
			await db
				.prepare(
					`UPDATE event_types
					SET name = ?, slug = ?, duration_minutes = ?, description = ?, is_active = ?, cover_image = ?,
						availability_calendars = ?, invite_calendar = ?,
						buffer_minutes = ?, min_notice_minutes = ?, max_advance_days = ?, google_calendar_ids = ?
					WHERE id = ? AND user_id = ?`
				)
				.bind(
					name.toString(),
					slugStr,
					parseInt(duration.toString()),
					description.toString(),
					isActive ? 1 : 0,
					coverImage ? coverImage.toString() : null,
					availabilityCalendars ? availabilityCalendars.toString() : null,
					inviteCalendar ? inviteCalendar.toString() : null,
					overrides.bufferMinutes,
					overrides.minNoticeMinutes,
					overrides.maxAdvanceDays,
					overrides.googleCalendarIds ? JSON.stringify(overrides.googleCalendarIds) : null,
					eventTypeId,
					userId
				)
				.run();

			await saveEventHours(db, userId, eventTypeId, overrides.hours);

			throw redirect(302, '/dashboard');
		} catch (error: any) {
			if (error?.status === 302) throw error; // Re-throw redirects
			console.error('Error updating event type:', error);
			return fail(500, { error: 'Failed to update event type' });
		}
	}
};
