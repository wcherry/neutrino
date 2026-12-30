'use client';

import React, { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { FileVersionItem } from '@neutrino/api-drive';
import { diffText } from './textDiff';
import styles from './DocComparePanel.module.css';

interface DocComparePanelProps {
  /** The saved version the document is compared with. */
  version: FileVersionItem;
  /** Reads what the document said in that version. */
  read: () => Promise<object | null>;
  /** The document as it is now. */
  current: object;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractFromNode(node: any): string {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  const parts: string[] = [];
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      const text = extractFromNode(child);
      if (text) parts.push(text);
    }
  }
  // Add newline after block nodes
  const blockTypes = ['paragraph', 'heading', 'listItem', 'blockquote', 'codeBlock'];
  const sep = blockTypes.includes(node.type) ? '\n' : '';
  return parts.join('') + sep;
}

// ── Component ──────────────────────────────────────────────────────────────────

export function DocComparePanel({ version, read, current }: DocComparePanelProps) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['version-content', version.fileId, version.id],
    queryFn: read,
    staleTime: Infinity,
  });
  const newText = extractFromNode(current);
  const diff = useMemo(() => (data === undefined ? null : diffText(extractFromNode(data), newText)), [data, newText]);

  return (
    <div className={styles.panel}>

      <div className={styles.versionLabels}>
        <div className={styles.versionLabel}>
          <span className={styles.versionDot} style={{ background: 'var(--palette-red-55)' }} />
          <span>{version.label ? `${version.label} (v${version.versionNumber})` : `Version ${version.versionNumber}`}</span>
          <span className={styles.versionDate}>
            {new Date(version.createdAt).toLocaleString()}
          </span>
        </div>
        <div className={styles.versionLabel}>
          <span className={styles.versionDot} style={{ background: 'var(--palette-green-45)' }} />
          <span>Now</span>
        </div>
      </div>

      <div className={styles.body}>
        {isLoading && (
          <div className={styles.loading}>Loading the version…</div>
        )}
        {isError && (
          <div className={styles.error}>This version could not be read.</div>
        )}
        {diff && (
          <div className={styles.diffView}>
            {diff.map((token, i) => {
              if (token.type === 'equal') {
                return <span key={i}>{token.text}</span>;
              }
              if (token.type === 'insert') {
                return (
                  <ins key={i} className={styles.insert}>
                    {token.text}
                  </ins>
                );
              }
              return (
                <del key={i} className={styles.delete}>
                  {token.text}
                </del>
              );
            })}
          </div>
        )}
        {diff && diff.every(t => t.type === 'equal') && (
          <div className={styles.noDiff}>No differences found between these versions.</div>
        )}
      </div>
    </div>
  );
}
