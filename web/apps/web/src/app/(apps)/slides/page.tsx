'use client';

import React, { useState } from 'react';
import { LayoutTemplate } from 'lucide-react';
import { Button } from '@neutrino/ui';
import { FileLibrary } from '../FileLibrary';
import dynamic from 'next/dynamic';

// Loaded on first use: the gallery brings the starter templates (and, for
// Slides, the slide renderer) with it, which the library itself never needs.
const NewSlideFromTemplateModal = dynamic(() => import('./NewSlideFromTemplateModal').then(m => m.NewSlideFromTemplateModal), { ssr: false });

export default function SlidesPage() {
  const [showTemplates, setShowTemplates] = useState(false);

  return (
    <>
      <FileLibrary
        library="slides"
        headerActions={
          <Button variant="secondary" icon={<LayoutTemplate size={16} />} onClick={() => setShowTemplates(true)}>
            New from template
          </Button>
        }
      />
      {showTemplates && <NewSlideFromTemplateModal onClose={() => setShowTemplates(false)} />}
    </>
  );
}
