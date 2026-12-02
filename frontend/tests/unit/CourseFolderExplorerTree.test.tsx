import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CourseFolderExplorer } from '../../src/modules/teacher/components/courses/CourseFolderExplorer';

const course: any = { modules: [
  { id: 'a', title: 'Pasta A', parentId: null, lessons: [{ id: 'lesson', title: 'Aula', video: { status: 'NONE' } }] },
  { id: 'b', title: 'Pasta B', parentId: null, lessons: [] },
  { id: 'c', title: 'Subpasta C', parentId: 'b', lessons: [] },
] };
function setup() {
  const onReparentModule = vi.fn(); const onMoveModule = vi.fn();
  render(<CourseFolderExplorer course={course} selectedLessonId={null} filter="all" busy={false} localUploads={{}} onFilterChange={vi.fn()} onSelectLesson={vi.fn()} onCreateModule={vi.fn()} onRenameModule={vi.fn()} onMoveModule={onMoveModule} onReparentModule={onReparentModule} onCreateLesson={vi.fn()} onMoveLesson={vi.fn()} />);
  return { onReparentModule, onMoveModule };
}
describe('movimentação de pastas', () => {
  it('permite mudar pai pelo teclado e impede escolher descendente como destino', () => {
    const { onReparentModule } = setup();
    fireEvent.change(screen.getByLabelText('Mover pasta Pasta A para'), { target: { value: 'c' } });
    expect(onReparentModule).toHaveBeenCalledWith('a', 'c');
    expect(within(screen.getByLabelText('Mover pasta Pasta B para')).queryByRole('option', { name: 'Subpasta C' })).toBeNull();
  });
  it('arrasta pasta sobre subpasta com suas aulas intactas', () => {
    const { onReparentModule } = setup();
    const source = screen.getByText('Pasta A', { selector: 'span' }).closest('li')!;
    const target = screen.getByText('Subpasta C', { selector: 'span' }).closest('li')!;
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100, height: 100 } as DOMRect);
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' };
    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer, clientY: 50 });
    fireEvent.drop(target, { dataTransfer, clientY: 50 });
    expect(onReparentModule).toHaveBeenCalledWith('a', 'c');
    expect(screen.getByText('Aula')).toBeTruthy();
  });
});
