'use client';

import React from 'react';
import { Sparkles, Check, X, ChevronRight } from 'lucide-react';
import type { Suggestion } from '@/lib/people/grouping';
import type { PersonView } from '@/lib/people/view';
import { FaceCrop } from './FaceCrop';
import styles from './SuggestionsPanel.module.css';

function SuggestionCard({
  from,
  to,
  confidence,
  onAccept,
  onReject,
}: {
  from: PersonView;
  to: PersonView;
  confidence: number;
  onAccept: () => void;
  onReject: () => void;
}) {
  return (
    <div className={styles.card}>
      <div className={styles.cardFaceSection}>
        <FaceCrop face={from.faces[0]} alt="The face in question" className={styles.faceThumbnail} />
      </div>

      <div className={styles.cardArrow}>
        <ChevronRight size={14} className={styles.arrowIcon} />
      </div>

      <div className={styles.cardPersonSection}>
        <FaceCrop face={to.faces[0]} className={styles.personThumbnail} />
        <span className={styles.personName}>
          {to.name}
        </span>
        <span className={styles.confidence}>{Math.round(confidence * 100)}% match</span>
      </div>

      <div className={styles.cardActions}>
        <button
          className={styles.acceptBtn}
          onClick={onAccept}
          title={`Yes, this is ${to.name}`}
        >
          <Check size={14} />
        </button>
        <button
          className={styles.rejectBtn}
          onClick={onReject}
          title={`No, this is not ${to.name}`}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

/** The questions that can be shown: both people still have a photo in the library. */
export function openQuestions(suggestions: Suggestion[], everybody: PersonView[]) {
  const by = new Map(everybody.map((p) => [p.id, p]));
  return suggestions.flatMap((s) => {
    const from = by.get(s.from);
    const to = by.get(s.to);
    return from && to ? [{ from, to, confidence: s.confidence }] : [];
  });
}

export type Question = ReturnType<typeof openQuestions>[number];

export function SuggestionsBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className={styles.badge} aria-label={`${count} suggestions`}>
      {count > 9 ? '9+' : count}
    </span>
  );
}

export function SuggestionsPanel({ questions, onAccept, onReject }: {
  questions: Question[];
  onAccept: (q: Question) => void;
  onReject: (q: Question) => void;
}) {
  return (
    <div className={styles.panel}>

      <p className={styles.panelHint}>
        These faces may belong to people you have named. Accept or reject each match.
      </p>

      {questions.length === 0 ? (
        <div className={styles.empty}>
          <Sparkles size={32} className={styles.emptyIcon} />
          <p>No suggestions right now.</p>
          <p className={styles.emptyHint}>
            Name somebody under People, and faces that look like theirs will appear here.
          </p>
        </div>
      ) : (
        <div className={styles.list}>
          {questions.map((q) => (
            <SuggestionCard key={q.from.id} {...q} onAccept={() => onAccept(q)} onReject={() => onReject(q)} />
          ))}
        </div>
      )}
    </div>
  );
}
