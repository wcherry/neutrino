/**
 * Where a starter template's model waits for the Sheets editor that opens the
 * new spreadsheet (see `NewSheetFromTemplateModal`). Its own module so the
 * editor can read it without loading the gallery.
 */
export const STARTER_TEMPLATE_KEY = (sheetId: string) => `neutrino:sheet-template:${sheetId}`;
