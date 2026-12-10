/**
 * Reschedule Booking API endpoint
 * Reschedules a booking to a new time slot without requiring attendee to re-enter details
 */

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { createCalendarEvent, cancelCalendarEvent, getValidAccessToken } from '$lib/server/google-calendar';
import { createOutlookCalendarEvent, cancelOutlookCalendarEvent, getValidOutlookAccessToken } from '$lib/server/outlook-calendar';
import { sendRescheduleEmail, sendAdminRescheduleNotification, getEmailTemplates, isEmailEnabled } from '$lib/server/email';
import { loadBusyTimes, parseUserSettings } from '$lib/server/busy';
import { generateSlots, loadRulesByDay, resolveEventLimits } from '$lib/server/slots';

export const POST: RequestHandler = async ({ request, platform }) => {
	const env = platform?.env;
	if (!env) {
		throw error(500, 'Platform env not available');
	}

	try {
		const body = await request.json() as {
			bookingId: string;
			newStartTime: string;
			newEndTime?: string; // not used: the end follows from the event duration
			timezone?: string;
		};
		const { bookingId, newStartTime, timezone } = body;

		// Validate required fields
		if (!bookingId || !newStartTime) {
			throw error(400, 'Missing required fields');
		}

		const db = env.DB;

		// Get the original booking with all details
		const originalBooking = await db
			.prepare(
				`SELECT b.id, b.user_id, b.event_type_id, b.start_time, b.end_time,
				b.attendee_name, b.attendee_email, b.attendee_notes, b.google_event_id, b.outlook_event_id,
				e.name as event_name, e.slug as event_slug, e.description as event_description,
				e.duration_minutes as duration, e.availability_calendars, e.google_calendar_ids, e.buffer_minutes,
				e.min_notice_minutes, e.max_advance_days,
				u.id as host_user_id, u.name as host_name, u.email as host_email,
				u.contact_email, u.settings, u.brand_color, u.timezone as host_timezone
				FROM bookings b
				JOIN event_types e ON b.event_type_id = e.id
				JOIN users u ON b.user_id = u.id
				WHERE b.id = ? AND b.status IN ('confirmed', 'rescheduled')`
			)
			.bind(bookingId)
			.first<{
				id: string;
				user_id: string;
				event_type_id: string;
				start_time: string;
				end_time: string;
				attendee_name: string;
				attendee_email: string;
				attendee_notes: string | null;
				google_event_id: string | null;
				outlook_event_id: string | null;
				event_name: string;
				event_slug: string;
				event_description: string | null;
				duration: number;
				availability_calendars: string | null;
				google_calendar_ids: string | null;
				buffer_minutes: number | null;
				min_notice_minutes: number | null;
				max_advance_days: number | null;
				host_user_id: string;
				host_name: string;
				host_email: string;
				contact_email: string | null;
				settings: string | null;
				brand_color: string | null;
				host_timezone: string | null;
			}>();

		if (!originalBooking) {
			throw error(404, 'Booking not found or already cancelled');
		}

		// The end time follows from the event duration, as for a new booking
		const newStartDateTime = new Date(newStartTime);
		if (Number.isNaN(newStartDateTime.getTime())) {
			throw error(400, 'Invalid start time');
		}
		const newEndDateTime = new Date(newStartDateTime.getTime() + originalBooking.duration * 60 * 1000);
		const oldStartDateTime = new Date(originalBooking.start_time);
		const oldEndDateTime = new Date(originalBooking.end_time);

		// Verify the new slot is offered, with the same check as a new booking. The booking
		// being moved, and its own calendar event, do not block its new time.
		const hostTimezone = originalBooking.host_timezone || 'UTC';
		const hostDateFormat = new Intl.DateTimeFormat('en-CA', {
			timeZone: hostTimezone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit'
		});
		const hostDate = hostDateFormat.format(newStartDateTime);
		const rulesByDay = await loadRulesByDay(db, originalBooking.user_id, originalBooking.event_type_id);
		const hostDayOfWeek = new Date(`${hostDate}T12:00:00Z`).getUTCDay();
		const busy = (
			await loadBusyTimes(
				env,
				db,
				originalBooking.user_id,
				parseUserSettings(originalBooking.settings),
				originalBooking.availability_calendars,
				new Date(newStartDateTime.getTime() - 24 * 60 * 60 * 1000),
				new Date(newStartDateTime.getTime() + 48 * 60 * 60 * 1000),
				originalBooking.google_calendar_ids
			)
		).filter(
			(b) =>
				new Date(b.start).getTime() !== oldStartDateTime.getTime() ||
				new Date(b.end).getTime() !== oldEndDateTime.getTime()
		);
		const offered = generateSlots({
			dateStr: hostDate,
			rules: rulesByDay.get(hostDayOfWeek) ?? [],
			durationMinutes: originalBooking.duration,
			timezone: hostTimezone,
			busy,
			limits: resolveEventLimits(originalBooking)
		});

		if (!offered.some((slot) => slot.start === newStartDateTime.toISOString())) {
			throw error(409, 'This time slot is no longer available');
		}

		// Move the event in the calendar that sent the original invite
		let newCalendarEventId: string | null = null;
		let newOutlookEventId: string | null = null;
		let newMeetingUrl: string | null = null;
		const notes = originalBooking.attendee_notes;
		const eventSummary = `${originalBooking.event_name} with ${originalBooking.attendee_name}`;
		const eventDescription = `${originalBooking.event_description || ''}\n\nAttendee: ${originalBooking.attendee_name} (${originalBooking.attendee_email})${notes ? `\n\nNotes from attendee:\n${notes}` : ''}`;

		if (originalBooking.outlook_event_id && env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET) {
			try {
				const outlookToken = await getValidOutlookAccessToken(
					db,
					originalBooking.user_id,
					env.MICROSOFT_CLIENT_ID,
					env.MICROSOFT_CLIENT_SECRET
				);

				try {
					await cancelOutlookCalendarEvent(outlookToken, originalBooking.outlook_event_id);
				} catch (err) {
					console.error('Error cancelling old Outlook Calendar event:', err);
				}

				const outlookEvent = await createOutlookCalendarEvent(outlookToken, {
					summary: eventSummary,
					description: eventDescription,
					startTime: newStartDateTime.toISOString(),
					endTime: newEndDateTime.toISOString(),
					attendeeEmail: originalBooking.attendee_email,
					hostEmail: originalBooking.host_email,
					createTeamsMeeting: true
				});

				newOutlookEventId = outlookEvent.id;
				newMeetingUrl = outlookEvent.onlineMeeting?.joinUrl || null;
			} catch (err) {
				console.error('Error with Outlook Calendar:', err);
				// Continue without calendar event if there's an error
			}
		} else {
			try {
				const accessToken = await getValidAccessToken(
					db,
					originalBooking.user_id,
					env.GOOGLE_CLIENT_ID,
					env.GOOGLE_CLIENT_SECRET
				);

				// Cancel old calendar event if it exists
				if (originalBooking.google_event_id) {
					try {
						await cancelCalendarEvent(accessToken, originalBooking.google_event_id);
					} catch (err) {
						console.error('Error cancelling old Google Calendar event:', err);
					}
				}

				// Create new calendar event
				const calendarEvent = await createCalendarEvent(accessToken, {
					summary: eventSummary,
					description: eventDescription,
					start: {
						dateTime: newStartDateTime.toISOString(),
						timeZone: 'UTC'
					},
					end: {
						dateTime: newEndDateTime.toISOString(),
						timeZone: 'UTC'
					},
					attendees: [
						{ email: originalBooking.attendee_email }
					],
					conferenceData: {
						createRequest: {
							requestId: crypto.randomUUID(),
							conferenceSolutionKey: { type: 'hangoutsMeet' }
						}
					}
				});

				newCalendarEventId = calendarEvent.id;
				newMeetingUrl = calendarEvent.hangoutLink || calendarEvent.htmlLink || null;
			} catch (err) {
				console.error('Error with Google Calendar:', err);
				// Continue without calendar event if there's an error
			}
		}

		// Update the booking with new times (keeping attendee info) and set status to confirmed
		await db
			.prepare(
				`UPDATE bookings SET
					start_time = ?,
					end_time = ?,
					google_event_id = ?,
					outlook_event_id = ?,
					meeting_url = ?,
					status = 'confirmed'
				WHERE id = ?`
			)
			.bind(
				newStartDateTime.toISOString(),
				newEndDateTime.toISOString(),
				newCalendarEventId,
				newOutlookEventId,
				newMeetingUrl,
				bookingId
			)
			.run();

		// Mark any pending reschedule proposals for this booking as superseded
		await db
			.prepare(`UPDATE reschedule_proposals SET status = 'counter_proposed', responded_at = CURRENT_TIMESTAMP WHERE booking_id = ? AND status = 'pending'`)
			.bind(bookingId)
			.run();

		// Cancel any old scheduled reminder emails and create new ones
		await db
			.prepare(`UPDATE scheduled_emails SET status = 'cancelled' WHERE booking_id = ? AND status = 'pending'`)
			.bind(bookingId)
			.run();

		// Invalidate availability cache for both old and new dates, keyed by host date like a new booking
		for (const date of new Set([hostDateFormat.format(oldStartDateTime), hostDate])) {
			await env.KV.delete(`availability:${originalBooking.event_slug}:${date}`);
			await env.KV.delete(`availability:month:${originalBooking.event_slug}:${date.slice(0, 7)}`);
		}

		// Send reschedule email (not cancellation email!)
		if (env.EMAILIT_API_KEY) {
			try {
				// Parse user settings for time format
				let timeFormat: '12h' | '24h' = '12h';
				try {
					const settings = originalBooking.settings ? JSON.parse(originalBooking.settings) : {};
					timeFormat = settings.timeFormat === '24h' ? '24h' : '12h';
				} catch {
					// Keep default
				}

				const replyToEmail = originalBooking.contact_email || originalBooking.host_email;
				const templates = await getEmailTemplates(db, originalBooking.user_id);

				// Check if reschedule email template is enabled (default to true)
				if (isEmailEnabled(templates, 'reschedule')) {
					const template = templates.get('reschedule');
					await sendRescheduleEmail(
						{
							attendeeName: originalBooking.attendee_name,
							attendeeEmail: originalBooking.attendee_email,
							eventName: originalBooking.event_name,
							eventDescription: originalBooking.event_description || '',
							startTime: newStartDateTime,
							endTime: newEndDateTime,
							oldStartTime: oldStartDateTime,
							oldEndTime: oldEndDateTime,
							meetingUrl: newMeetingUrl,
							bookingId: originalBooking.id,
							hostName: originalBooking.host_name,
							hostEmail: originalBooking.host_email,
							hostContactEmail: originalBooking.contact_email || undefined,
							appUrl: env.APP_URL || '',
							timeFormat,
							timezone: timezone || 'UTC',
							brandColor: originalBooking.brand_color || undefined,
							attendeeNotes: originalBooking.attendee_notes
						},
						{
							apiKey: env.EMAILIT_API_KEY,
							from: env.EMAIL_FROM || originalBooking.host_email,
							replyTo: replyToEmail
						},
						template?.subject || undefined
					);
				}

				// Send admin notification
				try {
					await sendAdminRescheduleNotification(
						{
							attendeeName: originalBooking.attendee_name,
							attendeeEmail: originalBooking.attendee_email,
							eventName: originalBooking.event_name,
							eventDescription: originalBooking.event_description || '',
							startTime: newStartDateTime,
							endTime: newEndDateTime,
							oldStartTime: oldStartDateTime,
							oldEndTime: oldEndDateTime,
							meetingUrl: newMeetingUrl,
							bookingId: originalBooking.id,
							hostName: originalBooking.host_name,
							hostEmail: originalBooking.host_email,
							appUrl: env.APP_URL || '',
							timeFormat,
							timezone: timezone || 'UTC',
							brandColor: originalBooking.brand_color || undefined,
							attendeeNotes: originalBooking.attendee_notes
						},
						originalBooking.host_email,
						{
							apiKey: env.EMAILIT_API_KEY,
							from: env.EMAIL_FROM || originalBooking.host_email
						}
					);
				} catch (adminEmailErr) {
					console.error('Failed to send admin reschedule notification:', adminEmailErr);
				}

				// Schedule new reminder emails
				const reminderTypes = ['reminder_24h', 'reminder_1h'] as const;
				const reminderOffsets: Record<string, number> = {
					'reminder_24h': 24 * 60 * 60 * 1000,
					'reminder_1h': 60 * 60 * 1000
				};

				for (const reminderType of reminderTypes) {
					if (isEmailEnabled(templates, reminderType)) {
						const scheduledFor = new Date(newStartDateTime.getTime() - reminderOffsets[reminderType]);
						if (scheduledFor > new Date()) {
							await db
								.prepare(`INSERT INTO scheduled_emails (booking_id, template_type, scheduled_for) VALUES (?, ?, ?)`)
								.bind(bookingId, reminderType, scheduledFor.toISOString())
								.run();
						}
					}
				}
			} catch (emailError) {
				console.error('Failed to send reschedule email:', emailError);
			}
		}

		return json({
			success: true,
			bookingId,
			meetingUrl: newMeetingUrl
		});
	} catch (err: any) {
		console.error('Reschedule error:', err);
		if (err?.status) throw err;
		throw error(500, 'Failed to reschedule booking');
	}
};
