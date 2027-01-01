import { request } from '@neutrino/api-core';

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/**
 * How an event shows the user's time. `away` is out of office. The server always sends it; an
 * older one may not, and absent reads as `busy`.
 */
export type Availability = 'busy' | 'free' | 'tentative' | 'away';

export interface EventResponse {
  id: string;
  title: string;
  description: string | null;
  startTime: string;
  endTime: string;
  allDay: boolean;
  location: string | null;
  recurrenceRule: string | null;
  attendees: string[];
  source: string;
  createdAt: string;
  updatedAt: string;
  timezone: string | null;
  /**
   * Set on an exception: the repeating event whose occurrence this row stands in for. Only
   * returned when the list asks for exceptions. See `agent_docs/recurrence-exceptions.md`.
   */
  recurringEventId?: string | null;
  /** Set on an exception: the occurrence's start in its series, before any edit. */
  originalStartTime?: string | null;
  /** An exception that deletes its occurrence. */
  cancelled?: boolean;
  /** The calendar the event belongs to; see `calendarApi.listCalendars`. */
  calendarId?: string | null;
  availability?: Availability;
  /** The attendees who were invited and what they said. Only the organiser is told. */
  guests?: EventGuest[];
  /** Set when somebody else invited the user: only they can change the event. */
  invitation?: EventInvitedBy;
  /** Its provider doesn't let this account change it (somebody else's meeting, for one). */
  readOnly?: boolean;
}

export type InvitationReply = 'pending' | 'accepted' | 'declined' | 'tentative';

export interface EventGuest {
  email: string;
  reply: InvitationReply;
  /** The invitation could not be delivered. */
  failed: boolean;
}

export interface EventInvitedBy {
  invitationId: string;
  organizerName: string;
  organizerEmail: string;
  reply: InvitationReply;
}

/** An invitation as its guest sees it. */
export interface InvitationResponse {
  id: string;
  organizerName: string;
  organizerEmail: string;
  /** The address that was invited. */
  email: string;
  reply: InvitationReply;
  /** The event in the guest's own calendar, once they said yes or maybe. */
  eventId: string | null;
  event: {
    title: string;
    description: string | null;
    location: string | null;
    startTime: string;
    endTime: string;
    allDay: boolean;
    timezone: string | null;
    recurrenceRule: string | null;
  };
}

export interface CreateEventRequest {
  title: string;
  description?: string | null;
  startTime: string;
  endTime: string;
  allDay?: boolean;
  location?: string | null;
  recurrenceRule?: string | null;
  attendees?: string[];
  timezone?: string | null;
  /** Absent, the user's default calendar. A read-only calendar is refused. */
  calendarId?: string | null;
  /** Absent, busy. */
  availability?: Availability;
  /** Invite the attendees. Absent, they are only a list and nobody hears anything. */
  inviteGuests?: boolean;
}

export interface UpdateEventRequest {
  title?: string;
  description?: string | null;
  startTime?: string;
  endTime?: string;
  allDay?: boolean;
  location?: string | null;
  recurrenceRule?: string | null;
  attendees?: string[];
  timezone?: string | null;
  /** Moves the event, and a repeating one's exceptions with it. Not for one occurrence. */
  calendarId?: string | null;
  availability?: Availability;
  /** Invite attendees who have not been. Not for one occurrence. */
  inviteGuests?: boolean;
}

/** "This and following": the new series' changes from the occurrence it starts at. */
export interface SplitEventRequest extends UpdateEventRequest {
  /** The occurrence's start in the series, before any edit. */
  originalStartTime: string;
}

export interface ListEventsResponse {
  events: EventResponse[];
}

// ---------------------------------------------------------------------------
// Calendar types — see `agent_docs/calendars.md`
// ---------------------------------------------------------------------------

/**
 * `local`: the user's own (one is the default). `connection`: a synced provider's events.
 * `holidays`: a country's holidays, computed by the client; it holds no events.
 */
export type CalendarKind = 'local' | 'connection' | 'holidays';

export interface CalendarResponse {
  id: string;
  name: string;
  /** `#rrggbb`. */
  color: string;
  visible: boolean;
  /** Its events can't be created, edited or deleted; the server refuses them (403). */
  readOnly: boolean;
  kind: CalendarKind;
  /** Where an event created without a calendar goes. Can't be deleted. */
  isDefault: boolean;
  /** Connection calendars: the provider, `google`, `outlook` or `apple`. */
  source: string | null;
  /** Connection calendars: changes to its events are sent back to the account. */
  twoWay?: boolean;
  /** Holiday calendars: ISO 3166-1 alpha-2. */
  country: string | null;
  /** Holiday calendars: a region of the country, as `date-holidays` names it. */
  region: string | null;
  /** Holiday calendars: observances (Mother's Day, Halloween) as well as public holidays. */
  includeObservances: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ListCalendarsResponse {
  calendars: CalendarResponse[];
}

export interface CreateCalendarRequest {
  /** Required for a `local` calendar; a holiday calendar defaults to its country code. */
  name?: string;
  color?: string;
  /** `local` (the default) or `holidays`. */
  kind?: Exclude<CalendarKind, 'connection'>;
  country?: string;
  region?: string | null;
  includeObservances?: boolean;
}

/** Only the fields given change. An empty `region` clears it. */
export interface UpdateCalendarRequest {
  name?: string;
  color?: string;
  visible?: boolean;
  region?: string;
  includeObservances?: boolean;
}

// ---------------------------------------------------------------------------
// Reminder types
// ---------------------------------------------------------------------------

export interface ReminderResponse {
  id: string;
  title: string;
  dueTime: string;
  completed: boolean;
  recurrenceRule: string | null;
  linkedEventId: string | null;
  linkedTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateReminderRequest {
  title: string;
  dueTime: string;
  recurrenceRule?: string | null;
  linkedEventId?: string | null;
  /** The task this reminder belongs to. A reminder links to an event or a task, not both. */
  linkedTaskId?: string | null;
}

export interface UpdateReminderRequest {
  title?: string;
  dueTime?: string;
  /** Completing a recurring reminder moves it to its next occurrence instead of marking it done. */
  completed?: boolean;
  recurrenceRule?: string | null;
  /** IANA zone the server steps a recurrence in, so a 09:00 reminder stays at 09:00 across DST. */
  timezone?: string;
}

/** Only the current occurrence of a repeating reminder: see `calendarApi.editReminderOccurrence`. */
export interface ReminderOccurrenceRequest {
  title?: string;
  dueTime?: string;
  /** The IANA zone the series is stepped on in. */
  timezone?: string;
}

export interface ReminderOccurrenceResponse {
  /** The one-off reminder the occurrence became. */
  reminder: ReminderResponse;
  /** The repeating reminder at its next occurrence, or null once its rule ran out and it went. */
  series: ReminderResponse | null;
}

export interface ListRemindersResponse {
  reminders: ReminderResponse[];
}

// ---------------------------------------------------------------------------
// Attachment types
// ---------------------------------------------------------------------------

export interface AttachmentResponse {
  id: string;
  eventId: string;
  fileId: string | null;
  name: string | null;
  note: string | null;
}

export interface CreateAttachmentRequest {
  fileId?: string | null;
  name?: string | null;
  note?: string | null;
}

export interface ListAttachmentsResponse {
  attachments: AttachmentResponse[];
}

// ---------------------------------------------------------------------------
// Task List types
// ---------------------------------------------------------------------------

export interface TaskListResponse {
  id: string;
  name: string;
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListTaskListsResponse {
  taskLists: TaskListResponse[];
}

export interface CreateTaskListRequest {
  name: string;
  color?: string;
}

// ---------------------------------------------------------------------------
// Task types
// ---------------------------------------------------------------------------

export interface TaskResponse {
  id: string;
  title: string;
  notes: string | null;
  done: boolean;
  dueDate: string | null;
  position: number;
  listId?: string | null;
  /** The calendar event this task is scheduled as, or null when it is not on the calendar. */
  eventId: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * `dueDate` is a real instant ("^fri 3pm"). When false it is a date, written as
   * `<day>T00:00:00Z` and read back in UTC. Absent from servers older than Smart Add.
   */
  dueHasTime?: boolean;
  startDate?: string | null;
  startHasTime?: boolean;
  /** 1 (high) to 3 (low), or null for no priority. */
  priority?: number | null;
  estimateMinutes?: number | null;
  location?: string | null;
  /** An RRULE body, the same strings reminders store. */
  recurrenceRule?: string | null;
  /** The next occurrence counts from the completion date ("*after 1 week"). */
  repeatAfterCompletion?: boolean;
  /** Lowercase, without the '#'. */
  tags?: string[];
  /**
   * The arrival geofence: a saved place (`calendarApi.listTaskPlaces`) or a one-off point, never
   * both; null when unset. Absent from servers older than geofencing (#243).
   */
  geoPlaceId?: string | null;
  geoLat?: number | null;
  geoLng?: number | null;
  /** The point's radius in metres, 100–2000. */
  geoRadiusM?: number | null;
  /**
   * Only on the response to completing a repeating task: the task created for its next
   * occurrence. The completed task stays done.
   */
  nextTask?: TaskResponse;
}

export interface ListTasksResponse {
  tasks: TaskResponse[];
}

export interface CreateTaskListRequest {
  name: string;
  color?: string;
}

export interface CreateTaskRequest {
  title: string;
  notes?: string | null;
  dueDate?: string | null;
  position?: number;
  dueHasTime?: boolean;
  startDate?: string | null;
  startHasTime?: boolean;
  priority?: number | null;
  estimateMinutes?: number | null;
  location?: string | null;
  recurrenceRule?: string | null;
  repeatAfterCompletion?: boolean;
  tags?: string[];
  /** A saved place or a point (lat and lng together), not both. */
  geoPlaceId?: string | null;
  geoLat?: number | null;
  geoLng?: number | null;
  geoRadiusM?: number | null;
}

export interface UpdateTaskRequest {
  title?: string;
  notes?: string | null;
  done?: boolean;
  dueDate?: string | null;
  position?: number;
  dueHasTime?: boolean;
  startDate?: string | null;
  startHasTime?: boolean;
  priority?: number | null;
  estimateMinutes?: number | null;
  location?: string | null;
  recurrenceRule?: string | null;
  repeatAfterCompletion?: boolean;
  tags?: string[];
  /** IANA zone to step a repeating task in when it is completed; UTC if absent. */
  timezone?: string;
  /**
   * The arrival geofence. Omit all four to leave it alone. Setting a place clears the point and
   * the other way round, so send all four whenever it changes (`geofenceFields`).
   */
  geoPlaceId?: string | null;
  geoLat?: number | null;
  geoLng?: number | null;
  geoRadiusM?: number | null;
}

// ---------------------------------------------------------------------------
// Saved places (task geofences) — end-to-end encrypted; see `sealPlace` in e2e-crypto
// ---------------------------------------------------------------------------

export interface TaskPlaceResponse {
  id: string;
  /** A v1 place envelope. The server can't read it. */
  encryptedPayload: string;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarExportFile {
  name: string;
  kind: 'calendar' | 'tasks' | 'reminders';
  /** Events (a repeating one counts once), tasks or reminders in the file. */
  count: number;
  ics: string;
}

export interface ListTaskPlacesResponse {
  places: TaskPlaceResponse[];
}

export interface ReorderTasksRequest {
  /**
   * The list whose tasks are being reordered. Omit it to reorder the caller's tasks as one
   * flat sequence, which is what the calendar sidebar does now that it no longer groups by
   * list.
   */
  listId?: string;
  /** Task IDs in the desired new order (index 0 = position 0). */
  taskIds: string[];
}

export interface ScheduleTaskRequest {
  startTime: string;
  endTime: string;
  allDay?: boolean;
  timezone?: string | null;
}

export interface TaskAttachmentResponse {
  id: string;
  taskId: string;
  fileId: string | null;
  name: string | null;
  note: string | null;
}

export interface ListTaskAttachmentsResponse {
  attachments: TaskAttachmentResponse[];
}

// ---------------------------------------------------------------------------
// Connection types (Phase 3 – external calendar integrations)
// ---------------------------------------------------------------------------

export type ConnectionProvider = 'google' | 'outlook' | 'apple' | 'yahoo';

export interface ConnectionResponse {
  id: string;
  provider: ConnectionProvider;
  email: string | null;
  caldavUrl: string | null;
  /** Changes made here are sent back to the account. */
  twoWay: boolean;
  /** Whether this provider's calendar can be synced both ways at all. */
  twoWayAvailable: boolean;
  /** The last change the provider would not take, in words for the user. */
  writeError: string | null;
  expiresAt: string | null;
  syncCursor: string | null;
  createdAt: string;
}

export interface ListConnectionsResponse {
  connections: ConnectionResponse[];
}

export interface CreateAppleConnectionRequest {
  caldavUrl: string;
  username: string;
  password: string;
}

export interface CreateYahooConnectionRequest {
  username: string;
  /** An app password from Yahoo's account security page. */
  password: string;
}

export interface CompleteGoogleOAuthRequest {
  code: string;
  /** From the redirect. It shows the server that this user started the sign-in. */
  state: string;
}

export interface CompleteOutlookOAuthRequest {
  code: string;
  /** From the redirect. It shows the server that this user started the sign-in. */
  state: string;
}

export interface TriggerSyncResponse {
  eventsSynced: number;
}

// ---------------------------------------------------------------------------

export const calendarApi = {
  // ── Events ──────────────────────────────────────────────────────────────

  /**
   * Every event in the range. With `exceptions`, every exception of every repeating one among
   * them too, for a caller that expands them (`expandRecurringEvents`); without, none, so a
   * caller that lists events as they are never sees a cancelled occurrence as an event.
   */
  async listEvents(from?: string, to?: string, options: { exceptions?: boolean } = {}): Promise<ListEventsResponse> {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (options.exceptions) params.set('exceptions', 'true');
    const qs = params.toString();
    return request<ListEventsResponse>(`/api/v1/calendar/events${qs ? `?${qs}` : ''}`);
  },

  async createEvent(body: CreateEventRequest): Promise<EventResponse> {
    return request<EventResponse>('/api/v1/calendar/events', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** Invitations to events still to come, soonest first, answered ones included. */
  async listInvitations(): Promise<{ invitations: InvitationResponse[] }> {
    return request('/api/v1/calendar/invitations');
  },

  async replyToInvitation(id: string, reply: InvitationReply): Promise<InvitationResponse> {
    return request(`/api/v1/calendar/invitations/${id}/reply`, { method: 'POST', body: JSON.stringify({ reply }) });
  },

  async getEvent(eventId: string): Promise<EventResponse> {
    return request<EventResponse>(`/api/v1/calendar/events/${eventId}`);
  },

  async updateEvent(eventId: string, body: UpdateEventRequest): Promise<EventResponse> {
    return request<EventResponse>(`/api/v1/calendar/events/${eventId}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  },

  async deleteEvent(eventId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/events/${eventId}`, { method: 'DELETE' });
  },

  // ── One occurrence of a repeating event ─────────────────────────────────
  // `originalStart` is the occurrence's start in its series, before any edit.

  /** "This event": saves the changes to one occurrence only. */
  async editOccurrence(seriesId: string, originalStart: string, body: UpdateEventRequest): Promise<EventResponse> {
    return request<EventResponse>(
      `/api/v1/calendar/events/${seriesId}/occurrences/${encodeURIComponent(originalStart)}`,
      { method: 'PUT', body: JSON.stringify(body) },
    );
  },

  /** "Delete this event". */
  async cancelOccurrence(seriesId: string, originalStart: string): Promise<void> {
    return request<void>(
      `/api/v1/calendar/events/${seriesId}/occurrences/${encodeURIComponent(originalStart)}`,
      { method: 'DELETE' },
    );
  },

  /** "This and following": ends the series before the occurrence and starts a new one there. */
  async splitEvent(seriesId: string, body: SplitEventRequest): Promise<EventResponse> {
    return request<EventResponse>(`/api/v1/calendar/events/${seriesId}/split`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** "Delete this and following events". */
  async deleteEventFrom(seriesId: string, originalStart: string): Promise<void> {
    return request<void>(
      `/api/v1/calendar/events/${seriesId}?fromOccurrence=${encodeURIComponent(originalStart)}`,
      { method: 'DELETE' },
    );
  },

  // ── Calendars ───────────────────────────────────────────────────────────

  /** The user's calendars, the default first. Hidden ones too: hiding is applied when drawing. */
  async listCalendars(): Promise<ListCalendarsResponse> {
    return request<ListCalendarsResponse>('/api/v1/calendar/calendars');
  },

  async createCalendar(body: CreateCalendarRequest): Promise<CalendarResponse> {
    return request<CalendarResponse>('/api/v1/calendar/calendars', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async updateCalendar(calendarId: string, body: UpdateCalendarRequest): Promise<CalendarResponse> {
    return request<CalendarResponse>(`/api/v1/calendar/calendars/${calendarId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  /** Deletes the calendar and every event in it. */
  async deleteCalendar(calendarId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/calendars/${calendarId}`, { method: 'DELETE' });
  },

  // ── Reminders ───────────────────────────────────────────────────────────

  async listReminders(eventId?: string): Promise<ListRemindersResponse> {
    const qs = eventId ? `?eventId=${encodeURIComponent(eventId)}` : '';
    return request<ListRemindersResponse>(`/api/v1/calendar/reminders${qs}`);
  },

  async listTaskReminders(taskId: string): Promise<ListRemindersResponse> {
    return request<ListRemindersResponse>(
      `/api/v1/calendar/reminders?taskId=${encodeURIComponent(taskId)}`
    );
  },

  async createReminder(body: CreateReminderRequest): Promise<ReminderResponse> {
    return request<ReminderResponse>('/api/v1/calendar/reminders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async updateReminder(reminderId: string, body: UpdateReminderRequest): Promise<ReminderResponse> {
    return request<ReminderResponse>(`/api/v1/calendar/reminders/${reminderId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  /**
   * "Delete this reminder" for a repeating one: moves it on to its next occurrence, or deletes
   * it once its rule has run out.
   */
  async skipReminder(reminderId: string, timezone: string): Promise<{ series: ReminderResponse | null }> {
    return request<{ series: ReminderResponse | null }>(`/api/v1/calendar/reminders/${reminderId}/skip`, {
      method: 'POST',
      body: JSON.stringify({ timezone }),
    });
  },

  /**
   * "Edit this reminder" for a repeating one: the current occurrence becomes a one-off reminder
   * with the changes, and the series moves on to its next occurrence.
   */
  async editReminderOccurrence(reminderId: string, body: ReminderOccurrenceRequest): Promise<ReminderOccurrenceResponse> {
    return request<ReminderOccurrenceResponse>(`/api/v1/calendar/reminders/${reminderId}/occurrence`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async deleteReminder(reminderId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/reminders/${reminderId}`, { method: 'DELETE' });
  },

  // ── Attachments ─────────────────────────────────────────────────────────

  async listAttachments(eventId: string): Promise<ListAttachmentsResponse> {
    return request<ListAttachmentsResponse>(`/api/v1/calendar/events/${eventId}/attachments`);
  },

  async createAttachment(eventId: string, body: CreateAttachmentRequest): Promise<AttachmentResponse> {
    return request<AttachmentResponse>(`/api/v1/calendar/events/${eventId}/attachments`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async deleteAttachment(eventId: string, attachmentId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/events/${eventId}/attachments/${attachmentId}`, { method: 'DELETE' });
  },

  // ── Task Lists ──────────────────────────────────────────────────────────

  async listTaskLists(): Promise<ListTaskListsResponse> {
    return request<ListTaskListsResponse>('/api/v1/calendar/tasks/lists');
  },

  async createTaskList(body: CreateTaskListRequest): Promise<TaskListResponse> {
    return request<TaskListResponse>('/api/v1/calendar/tasks/lists', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async listTasks(listId: string): Promise<ListTasksResponse> {
    return request<ListTasksResponse>(`/api/v1/calendar/tasks?listId=${encodeURIComponent(listId)}`);
  },

  async listAllTasks(): Promise<TaskResponse[]> {
    return request<TaskResponse[]>('/api/v1/calendar/tasks');
  },

  async createTask(body: CreateTaskRequest): Promise<TaskResponse> {
    return request<TaskResponse>('/api/v1/calendar/tasks', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async addTaskToList(taskId: string, listId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/tasks/${taskId}/lists/${listId}`, {
      method: 'POST',
    });
  },

  /** Takes a task out of a list; the task itself is kept. */
  async removeTaskFromList(taskId: string, listId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/tasks/${taskId}/lists/${listId}`, {
      method: 'DELETE',
    });
  },

  /** Deletes a task for good, with its tags, attachments and reminders, and its event if scheduled. */
  async deleteTask(taskId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/tasks/${taskId}`, { method: 'DELETE' });
  },

  /** Renames or recolours a list; `color: null` clears it. */
  async updateTaskList(listId: string, body: { name?: string; color?: string | null }): Promise<TaskListResponse> {
    return request<TaskListResponse>(`/api/v1/calendar/tasks/lists/${listId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  /** Deletes a list. Its tasks are kept, out of the list. */
  async deleteTaskList(listId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/tasks/lists/${listId}`, { method: 'DELETE' });
  },

  async updateTask(taskId: string, body: UpdateTaskRequest): Promise<TaskResponse> {
    return request<TaskResponse>(`/api/v1/calendar/tasks/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async reorderTasks(body: ReorderTasksRequest): Promise<void> {
    return request<void>('/api/v1/calendar/tasks/reorder', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  // ── Task scheduling ─────────────────────────────────────────────────────

  /** Put a task on the calendar, or move the event it is already scheduled as. */
  async scheduleTask(taskId: string, body: ScheduleTaskRequest): Promise<EventResponse> {
    return request<EventResponse>(`/api/v1/calendar/tasks/${taskId}/event`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  /** Take a task off the calendar, deleting the event it was scheduled as. */
  async unscheduleTask(taskId: string): Promise<TaskResponse> {
    return request<TaskResponse>(`/api/v1/calendar/tasks/${taskId}/event`, {
      method: 'DELETE',
    });
  },

  // ── Task attachments ────────────────────────────────────────────────────

  async listTaskAttachments(taskId: string): Promise<ListTaskAttachmentsResponse> {
    return request<ListTaskAttachmentsResponse>(`/api/v1/calendar/tasks/${taskId}/attachments`);
  },

  async createTaskAttachment(
    taskId: string,
    body: CreateAttachmentRequest
  ): Promise<TaskAttachmentResponse> {
    return request<TaskAttachmentResponse>(`/api/v1/calendar/tasks/${taskId}/attachments`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async deleteTaskAttachment(taskId: string, attachmentId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/tasks/${taskId}/attachments/${attachmentId}`, {
      method: 'DELETE',
    });
  },

  // ── Saved places ────────────────────────────────────────────────────────

  /** The user's saved places, as ciphertext. 404 from a server older than geofencing. */
  /** Every calendar, task list and reminder that holds anything, each as an `.ics` file. */
  async exportCalendars(): Promise<{ files: CalendarExportFile[] }> {
    return request<{ files: CalendarExportFile[] }>('/api/v1/calendar/export');
  },

  async listTaskPlaces(): Promise<ListTaskPlacesResponse> {
    return request<ListTaskPlacesResponse>('/api/v1/calendar/task-places');
  },

  async createTaskPlace(encryptedPayload: string): Promise<TaskPlaceResponse> {
    return request<TaskPlaceResponse>('/api/v1/calendar/task-places', {
      method: 'POST',
      body: JSON.stringify({ encryptedPayload }),
    });
  },

  async updateTaskPlace(placeId: string, encryptedPayload: string): Promise<TaskPlaceResponse> {
    return request<TaskPlaceResponse>(`/api/v1/calendar/task-places/${placeId}`, {
      method: 'PATCH',
      body: JSON.stringify({ encryptedPayload }),
    });
  },

  /** Deletes the place; the server takes it off every task that used it. */
  async deleteTaskPlace(placeId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/task-places/${placeId}`, { method: 'DELETE' });
  },

  // ── Connections ─────────────────────────────────────────────────────────

  async listConnections(): Promise<ListConnectionsResponse> {
    return request<ListConnectionsResponse>('/api/v1/calendar/connections');
  },

  async connectGoogle(): Promise<{ authUrl: string }> {
    return request<{ authUrl: string }>('/api/v1/calendar/connections/google', { method: 'POST' });
  },

  /**
   * Step 2 of the Google OAuth flow.
   * The frontend callback page captures the authorization code from the URL
   * and calls this method to exchange it for tokens on the backend.
   * This endpoint is authenticated with the user's existing JWT.
   */
  async completeGoogleOAuth(code: string, state: string): Promise<ConnectionResponse> {
    return request<ConnectionResponse>('/api/v1/calendar/connections/google/complete', {
      method: 'POST',
      body: JSON.stringify({ code, state } satisfies CompleteGoogleOAuthRequest),
    });
  },

  async connectOutlook(): Promise<{ authUrl: string }> {
    return request<{ authUrl: string }>('/api/v1/calendar/connections/outlook', { method: 'POST' });
  },

  /**
   * Step 2 of the Outlook OAuth flow — the counterpart of
   * {@link calendarApi.completeGoogleOAuth}, called by the callback page with the
   * code Microsoft put in the URL and the user's existing JWT.
   */
  async completeOutlookOAuth(code: string, state: string): Promise<ConnectionResponse> {
    return request<ConnectionResponse>('/api/v1/calendar/connections/outlook/complete', {
      method: 'POST',
      body: JSON.stringify({ code, state } satisfies CompleteOutlookOAuthRequest),
    });
  },

  async connectApple(body: CreateAppleConnectionRequest): Promise<ConnectionResponse> {
    return request<ConnectionResponse>('/api/v1/calendar/connections/apple', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async connectYahoo(body: CreateYahooConnectionRequest): Promise<ConnectionResponse> {
    return request<ConnectionResponse>('/api/v1/calendar/connections/yahoo', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async disconnectConnection(connectionId: string): Promise<void> {
    return request<void>(`/api/v1/calendar/connections/${connectionId}`, { method: 'DELETE' });
  },

  /**
   * Turns two-way sync on or off. Answers with an `authUrl` to send the browser to when the
   * account has yet to allow changes; it is on once that comes back.
   */
  async setTwoWaySync(connectionId: string, enabled: boolean): Promise<{ connection: ConnectionResponse; authUrl?: string }> {
    return request(`/api/v1/calendar/connections/${connectionId}/two-way`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    });
  },

  async triggerSync(connectionId: string): Promise<TriggerSyncResponse> {
    return request<TriggerSyncResponse>('/api/v1/calendar/sync/trigger', {
      method: 'POST',
      body: JSON.stringify({ connectionId }),
    });
  },
};

/** An invitation opened by the link in its email, signed in or not. */
export const invitationLinkApi = {
  read: (token: string) => request<InvitationResponse>('/api/v1/calendar/invitation-link', { headers: { 'X-Invitation-Token': token } }),
  reply: (token: string, reply: InvitationReply) =>
    request<InvitationResponse>('/api/v1/calendar/invitation-link/reply', {
      method: 'POST', headers: { 'X-Invitation-Token': token }, body: JSON.stringify({ reply }),
    }),
  /** No more invitations from this server to the address the link was sent to. */
  stop: (token: string) =>
    request<void>('/api/v1/calendar/invitation-link/stop', { method: 'POST', headers: { 'X-Invitation-Token': token } }),
};
