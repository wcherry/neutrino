/**
 * The built-in starter decks Slides' New from template offers beside the user's
 * own `.potx` templates (issue #235).
 *
 * A starter is a presentation built in code, the counterpart of Sheets'
 * `SHEET_TEMPLATES`: picking one writes it into a new deck as that deck's first
 * body, so it is stored, encrypted and reopened exactly like anything made by
 * hand. Each builds fresh element ids on every call, so two decks made from the
 * same starter share nothing.
 */

import type { Slide, SlideElement, SlidePresentation, TextStyle, Theme } from './slideEditorTypes';
import { makeDefaultMaster, uid } from './slideEditorConstants';

export interface SlideStarterTemplate {
  id: string;
  name: string;
  description: string;
  build: () => SlidePresentation;
}

// ── Small helpers to keep the decks below readable ─────────────────────────

const FONT = 'Inter';

function style(theme: Theme, over: Partial<TextStyle>): TextStyle {
  return {
    fontSize: 24, bold: false, italic: false, underline: false,
    color: theme.textColor, align: 'left', fontFamily: FONT, ...over,
  };
}

function text(theme: Theme, x: number, y: number, w: number, h: number, content: string, over: Partial<TextStyle> = {}): SlideElement {
  return { id: uid(), type: 'text', x, y, w, h, content, style: style(theme, over) };
}

function bar(theme: Theme, x: number, y: number, w: number, h: number, fill = theme.primaryColor): SlideElement {
  return { id: uid(), type: 'shape', shape: 'rect', x, y, w, h, fill, stroke: 'transparent', strokeWidth: 0 };
}

function slide(theme: Theme, elements: SlideElement[], background = theme.backgroundColor): Slide {
  return {
    id: uid(),
    background: { type: 'color', value: background },
    elements,
    notes: '',
    transition: theme.defaultTransition,
  };
}

/** A cover: a big centred title over a subtitle, on the theme's primary colour. */
function cover(theme: Theme, title: string, subtitle: string): Slide {
  return slide(theme, [
    text(theme, 10, 30, 80, 22, title, { fontSize: 48, bold: true, color: '#ffffff', align: 'center' }),
    text(theme, 15, 56, 70, 12, subtitle, { fontSize: 22, color: '#ffffff', align: 'center' }),
  ], theme.primaryColor);
}

/** A titled slide of bullet points. */
function bullets(theme: Theme, title: string, points: string[]): Slide {
  return slide(theme, [
    text(theme, 5, 5, 90, 14, title, { fontSize: 36, bold: true }),
    bar(theme, 5, 20, 90, 1),
    text(theme, 5, 25, 90, 65, points.join('\n'), { fontSize: 24, listType: 'bullet', lineHeight: 1.4 }),
  ]);
}

/** A titled slide of two labelled columns. */
function columns(theme: Theme, title: string, left: [string, string[]], right: [string, string[]]): Slide {
  return slide(theme, [
    text(theme, 5, 5, 90, 14, title, { fontSize: 36, bold: true }),
    bar(theme, 5, 20, 90, 1),
    text(theme, 5, 25, 43, 9, left[0], { fontSize: 24, bold: true, color: theme.primaryColor }),
    text(theme, 5, 35, 43, 55, left[1].join('\n'), { fontSize: 20, listType: 'bullet', lineHeight: 1.4 }),
    text(theme, 52, 25, 43, 9, right[0], { fontSize: 24, bold: true, color: theme.primaryColor }),
    text(theme, 52, 35, 43, 55, right[1].join('\n'), { fontSize: 20, listType: 'bullet', lineHeight: 1.4 }),
  ]);
}

/** A closing slide: one line, centred. */
function closing(theme: Theme, line: string, detail: string): Slide {
  return slide(theme, [
    text(theme, 10, 35, 80, 16, line, { fontSize: 44, bold: true, align: 'center', color: theme.primaryColor }),
    text(theme, 15, 54, 70, 10, detail, { fontSize: 20, align: 'center' }),
  ]);
}

function theme(name: string, primaryColor: string, accentColor: string): Theme {
  return {
    name,
    primaryColor,
    accentColor,
    backgroundColor: '#ffffff',
    textColor: '#1f2937',
    fontFamily: FONT,
    defaultTransition: 'fade',
  };
}

function deck(t: Theme, slides: Slide[]): SlidePresentation {
  return { slides, theme: t, master: { ...makeDefaultMaster(), titleColor: t.textColor } };
}

// ── The starters ───────────────────────────────────────────────────────────

export const SLIDE_STARTER_TEMPLATES: SlideStarterTemplate[] = [
  {
    id: 'pitch-deck',
    name: 'Pitch deck',
    description: 'Problem, solution, market and the ask',
    build: () => {
      const t = theme('Pitch', '#4f46e5', '#818cf8');
      return deck(t, [
        cover(t, 'Company name', 'One line on what you do'),
        bullets(t, 'The problem', ['Who has it', 'How they deal with it today', 'Why that falls short']),
        bullets(t, 'Our solution', ['What it is', 'How it works', 'Why now']),
        columns(t, 'Market', ['Who buys', ['Primary customer', 'Size of the market']], ['How we win', ['Our edge', 'Competition']]),
        bullets(t, 'Traction', ['Customers or users', 'Growth so far', 'Milestones ahead']),
        closing(t, 'The ask', 'How much, and what it gets done'),
      ]);
    },
  },
  {
    id: 'project-status',
    name: 'Project status update',
    description: 'Progress, risks and next steps',
    build: () => {
      const t = theme('Status', '#0f766e', '#2dd4bf');
      return deck(t, [
        cover(t, 'Project name', 'Status update · Date'),
        bullets(t, 'Summary', ['Overall status', 'Highlights since the last update', 'Decisions needed']),
        columns(t, 'Progress', ['Done', ['Milestone', 'Milestone']], ['In progress', ['Milestone', 'Milestone']]),
        bullets(t, 'Risks and issues', ['Risk — impact — mitigation', 'Issue — owner — due date']),
        bullets(t, 'Next steps', ['Step — owner — date', 'Step — owner — date']),
      ]);
    },
  },
  {
    id: 'lesson',
    name: 'Lesson',
    description: 'Objectives, content, activity and recap',
    build: () => {
      const t = theme('Lesson', '#c2410c', '#fb923c');
      return deck(t, [
        cover(t, 'Lesson title', 'Course · Session'),
        bullets(t, 'Learning objectives', ['By the end you will be able to…', '…', '…']),
        bullets(t, 'Key ideas', ['First idea', 'Second idea', 'Third idea']),
        bullets(t, 'Activity', ['What to do', 'How long', 'What to hand in']),
        bullets(t, 'Recap', ['What we covered', 'What comes next']),
        closing(t, 'Questions?', 'Contact details'),
      ]);
    },
  },
  {
    id: 'team-meeting',
    name: 'Team meeting',
    description: 'Agenda, updates and actions',
    build: () => {
      const t = theme('Meeting', '#1d4ed8', '#60a5fa');
      return deck(t, [
        cover(t, 'Team meeting', 'Date'),
        bullets(t, 'Agenda', ['Updates', 'Discussion', 'Actions']),
        columns(t, 'Updates', ['Wins', ['…', '…']], ['Blockers', ['…', '…']]),
        bullets(t, 'Discussion', ['Topic one', 'Topic two']),
        bullets(t, 'Actions', ['Action — owner — date', 'Action — owner — date']),
      ]);
    },
  },
];
