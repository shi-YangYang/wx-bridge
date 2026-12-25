import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** 顶栏页面操作插槽：页面把主操作按钮/上下文标签 portal 到底层 chrome，不在内容区重复大标题。 */
export const PageActionSlotContext = createContext<HTMLElement | null>(null);

export function PageActions({ children }: { children: ReactNode }) {
  const slot = useContext(PageActionSlotContext);
  return slot ? createPortal(children, slot) : null;
}
