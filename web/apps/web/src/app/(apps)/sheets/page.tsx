'use client';

import React, { useState } from 'react';
import { LayoutTemplate } from 'lucide-react';
import { Button } from '@neutrino/ui';
import { FileLibrary } from '../FileLibrary';
import dynamic from 'next/dynamic';

// Loaded on first use: the gallery brings the starter templates (and, for
// Slides, the slide renderer) with it, which the library itself never needs.
const NewSheetFromTemplateModal = dynamic(() => import('./NewSheetFromTemplateModal').then(m => m.NewSheetFromTemplateModal), { ssr: false });

export default function SheetsPage() {
  const [showTemplates, setShowTemplates] = useState(false);

  return (
    <>
      <FileLibrary
        library="sheets"
        headerActions={
          <Button variant="secondary" icon={<LayoutTemplate size={16} />} onClick={() => setShowTemplates(true)}>
            New from template
          </Button>
        }
      />
      {showTemplates && <NewSheetFromTemplateModal onClose={() => setShowTemplates(false)} />}
    </>
  );
}
