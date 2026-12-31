'use client';

import { useRef, useState, useCallback } from 'react';
import type { CFRule } from '../types';
import type { SheetPart } from './useSheets';

export function useConditionalFormatting() {
    const sheetsConditionalFormatsRef = useRef<CFRule[][]>([[]]);
    const [conditionalFormats, setConditionalFormats] = useState<CFRule[]>([]);
    const conditionalFormatsRef = useRef<CFRule[]>([]);

    const updateConditionalFormats = useCallback((rules: CFRule[]) => {
        conditionalFormatsRef.current = rules;
        setConditionalFormats(rules);
    }, []);

    const part: SheetPart<CFRule[]> = {
        all: sheetsConditionalFormatsRef, current: conditionalFormatsRef, value: conditionalFormats, set: setConditionalFormats, blank: () => [],
    };
    return { conditionalFormats, conditionalFormatsRef, updateConditionalFormats, part };
}
