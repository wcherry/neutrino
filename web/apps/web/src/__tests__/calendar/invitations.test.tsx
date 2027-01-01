import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EventResponse, InvitationResponse } from '@neutrino/api-calendar';

const api = vi.hoisted(() => ({
  replyToInvitation: vi.fn(), listInvitations: vi.fn(), read: vi.fn(), reply: vi.fn(), stop: vi.fn(),
}));
vi.mock('@neutrino/api-calendar', () => ({
  calendarApi: { replyToInvitation: api.replyToInvitation, listInvitations: api.listInvitations },
  invitationLinkApi: { read: api.read, reply: api.reply, stop: api.stop },
}));
vi.mock('@/lib/api', () => ({ calendarApi: { listAttachments: async () => ({ attachments: [] }) } }));

import { EventPeople, InvitationsPanel } from '@/app/(apps)/calendar/invitations';
import { eventWhen } from '@/app/(apps)/calendar/invitationText';
import NewEventModal from '@/app/(apps)/calendar/NewEventModal';
import InvitationPage from '@/app/(public)/invitation/page';

const event = (over: Partial<EventResponse> = {}) => ({
  id: 'e1', title: 'Lunch', description: null, startTime: '2099-01-05T10:00:00Z', endTime: '2099-01-05T11:00:00Z',
  allDay: false, location: null, recurrenceRule: null, attendees: [], source: 'local', timezone: null, ...over,
}) as EventResponse;
const invitation = (over: Partial<InvitationResponse> = {}): InvitationResponse => ({
  id: 'i1', organizerName: 'Ada', organizerEmail: 'ada@x.org', email: 'bob@x.org', reply: 'pending', eventId: null,
  event: { title: 'Lunch', description: null, location: 'Room 1', startTime: '2099-01-05T10:00:00Z',
    endTime: '2099-01-05T11:00:00Z', allDay: false, timezone: null, recurrenceRule: null },
  ...over,
});
const show = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

beforeEach(() => vi.clearAllMocks());

describe('the invitation box on the event form', () => {
  const box = () => screen.queryByRole('checkbox', { name: /Send an invitation to/ }) as HTMLInputElement | null;
  const add = (email: string) => {
    fireEvent.change(screen.getByPlaceholderText('Add guest email'), { target: { value: email } });
    fireEvent.click(screen.getByText('Add'));
  };
  const save = () => fireEvent.submit(document.getElementById('new-event-form')!);

  it('is ticked for a guest added here, and can be unticked', () => {
    const onCreate = vi.fn();
    show(<NewEventModal defaultDate={new Date()} onClose={() => {}} onCreate={onCreate} isPending={false} />);
    fireEvent.change(screen.getByPlaceholderText('Event title'), { target: { value: 'Lunch' } });
    expect(box()).toBeNull();
    add('bob@x.org');
    expect(box()!.checked).toBe(true);
    save();
    expect(onCreate.mock.calls[0]![0]).toMatchObject({ attendees: ['bob@x.org'], inviteGuests: true });
    fireEvent.click(box()!);
    save();
    expect(onCreate.mock.calls[1]![0]).not.toHaveProperty('inviteGuests');
  });

  it('is not ticked for guests that came with the event, and is gone for one occurrence or once invited', () => {
    const props = { defaultDate: new Date(), onClose: () => {}, onCreate: () => {}, isPending: false };
    const imported = event({ attendees: ['boss@y.org'] });
    const { unmount } = show(<NewEventModal {...props} existingEvent={imported} />);
    expect(box()!.checked).toBe(false);
    add('bob@x.org');
    expect(box()!.checked).toBe(false);
    unmount();
    const once = show(<NewEventModal {...props} existingEvent={imported} scope="this" />);
    expect(box()).toBeNull();
    once.unmount();
    show(<NewEventModal {...props} existingEvent={event({
      attendees: ['Boss@y.org'], guests: [{ email: 'boss@y.org', reply: 'pending', failed: false }],
    })} />);
    expect(box()).toBeNull();
  });
});

describe('people on an event', () => {
  it('shows the organiser what each guest said', () => {
    show(<EventPeople event={event({
      attendees: ['a@y.org', 'b@y.org', 'c@y.org'],
      guests: [{ email: 'a@y.org', reply: 'tentative', failed: false }, { email: 'b@y.org', reply: 'pending', failed: true }],
    })} />);
    expect(screen.getAllByTestId('event-guest').map((g) => g.textContent)).toEqual([
      'a@y.orgMaybe', 'b@y.orgCould not be reached', 'c@y.org',
    ]);
  });

  it('lets a guest change their answer, and closes when they say no', async () => {
    const closed = vi.fn();
    api.replyToInvitation.mockImplementation(async (_: string, reply: string) => invitation({ reply: reply as never }));
    show(<EventPeople onAnswered={closed} event={event({
      invitation: { invitationId: 'i1', organizerName: 'Ada', organizerEmail: 'ada@x.org', reply: 'accepted' },
    })} />);
    expect(screen.getByText('Yes').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByText('Yes'));
    expect(api.replyToInvitation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Maybe'));
    await waitFor(() => expect(screen.getByText('Maybe').getAttribute('aria-pressed')).toBe('true'));
    expect(closed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('No'));
    await waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it('lists only unanswered invitations beside the calendar, and says why an answer failed', async () => {
    api.replyToInvitation.mockRejectedValue(new Error('This event was cancelled'));
    show(<InvitationsPanel invitations={[invitation(), invitation({ id: 'i2', reply: 'declined' })]} />);
    expect(screen.getAllByTestId('invitation')).toHaveLength(1);
    fireEvent.click(screen.getByText('Yes'));
    expect((await screen.findByRole('alert')).textContent).toBe('This event was cancelled');
  });
});

describe('the page a link in an email opens', () => {
  it('answers nothing until a button is clicked', async () => {
    window.location.hash = '#t=tok.en&r=accepted';
    api.read.mockResolvedValue(invitation());
    api.reply.mockResolvedValue(invitation({ reply: 'accepted' }));
    show(<InvitationPage />);
    await screen.findByText('Room 1');
    expect(api.read).toHaveBeenCalledWith('tok.en');
    expect(api.reply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Yes'));
    await screen.findByText(/You said yes/);
    expect(api.reply).toHaveBeenCalledWith('tok.en', 'accepted');
  });

  it('stops invitations, also only when asked, and shows a link that does not work', async () => {
    window.location.hash = '#t=x&stop';
    api.read.mockResolvedValue(invitation());
    api.stop.mockResolvedValue(undefined);
    const { unmount } = show(<InvitationPage />);
    const button = await screen.findByText(/Stop invitations to bob@x.org/);
    expect(api.stop).not.toHaveBeenCalled();
    fireEvent.click(button);
    await screen.findByText(/No more invitations will be sent/);
    unmount();
    api.read.mockRejectedValue(new Error('This link does not work'));
    show(<InvitationPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('does not work');
  });
});

it('says when an all-day event is without moving it to another day', () => {
  const e = { ...invitation().event, allDay: true, startTime: '2099-01-05T00:00:00Z', endTime: '2099-01-05T23:59:59Z' };
  expect(eventWhen(e)).toMatch(/5/);
  expect(eventWhen(e)).not.toMatch(/[46],? /);
  expect(eventWhen({ ...e, recurrenceRule: 'FREQ=DAILY' })).toMatch(/, repeating$/);
});
