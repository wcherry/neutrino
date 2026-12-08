import { Suspense } from 'react';
import { EditorSession } from '../../editorSession';
import { ListEditor } from './ListEditor';

export default function ListEditorPage() {
  return (
    <Suspense>
      <EditorSession editor={ListEditor} />
    </Suspense>
  );
}
