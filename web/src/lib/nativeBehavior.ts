import { useEffect } from 'react';

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
const ALLOW_NATIVE_MENU_SELECTOR = `${EDITABLE_SELECTOR}, [data-allow-native], [data-native-menu]`;
const ALLOW_DROP_SELECTOR = `${EDITABLE_SELECTOR}, .ant-upload, [data-allow-drop]`;

function closestElement(target: EventTarget | null, selector: string): Element | null {
  return target instanceof Element ? target.closest(selector) : null;
}

/**
 * 让 Web 控制台贴近原生应用：
 * - 非编辑区域禁用右键菜单、选中拖拽、图片/链接拖拽、中键自动滚动与文件误拖入导航
 * - 保留输入框/文本域/可编辑区原生粘贴，保留上传拖拽区（.ant-upload）
 * - 文本是否可选中由 CSS user-select 决定（消息气泡、表格、代码块与输入区可选择复制）
 * - 触摸端通过 CSS 禁用双击缩放、点击高亮与下拉刷新弹性滚动
 */
export function useNativeBehaviorGuard(): void {
  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (closestElement(event.target, ALLOW_NATIVE_MENU_SELECTOR)) return;
      event.preventDefault();
    };

    const onDragStart = (event: DragEvent) => {
      if (closestElement(event.target, '[data-allow-drag]')) return;
      event.preventDefault();
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 1) return;
      if (closestElement(event.target, EDITABLE_SELECTOR)) return;
      event.preventDefault();
    };

    const onAuxClick = (event: MouseEvent) => {
      if (event.button !== 1) return;
      if (closestElement(event.target, EDITABLE_SELECTOR)) return;
      event.preventDefault();
    };

    const onSelectStart = (event: Event) => {
      if (closestElement(event.target, EDITABLE_SELECTOR)) return;
      const element = event.target instanceof Element ? event.target : null;
      if (!element) return;
      const style = window.getComputedStyle(element);
      const userSelect = (style as CSSStyleDeclaration & { webkitUserSelect?: string }).userSelect
        || (style as CSSStyleDeclaration & { webkitUserSelect?: string }).webkitUserSelect;
      if (userSelect === 'none') event.preventDefault();
    };

    const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');

    const onDragOver = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      if (closestElement(event.target, ALLOW_DROP_SELECTOR)) return;
      event.preventDefault();
    };

    const onDrop = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      if (closestElement(event.target, ALLOW_DROP_SELECTOR)) return;
      event.preventDefault();
    };

    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('dragstart', onDragStart);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('auxclick', onAuxClick);
    document.addEventListener('selectstart', onSelectStart);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('dragstart', onDragStart);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('auxclick', onAuxClick);
      document.removeEventListener('selectstart', onSelectStart);
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
    };
  }, []);
}
