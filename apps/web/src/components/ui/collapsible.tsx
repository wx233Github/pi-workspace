/**
 * shadcn/ui Collapsible（Radix primitives）。
 *
 * 三个部件都支持 asChild：调用方借此保留原有 DOM 元素与类名，
 * 只接管展开状态与无障碍属性。
 */
import {
  Collapsible as CollapsiblePrimitive,
  CollapsibleContent as CollapsibleContentPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from '@radix-ui/react-collapsible';
import type { ComponentProps, JSX } from 'react';

function Collapsible({ ...props }: ComponentProps<typeof CollapsiblePrimitive>): JSX.Element {
  return <CollapsiblePrimitive data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ ...props }: ComponentProps<typeof CollapsibleTriggerPrimitive>): JSX.Element {
  return <CollapsibleTriggerPrimitive data-slot="collapsible-trigger" {...props} />;
}

function CollapsibleContent({ ...props }: ComponentProps<typeof CollapsibleContentPrimitive>): JSX.Element {
  return <CollapsibleContentPrimitive data-slot="collapsible-content" {...props} />;
}

export { Collapsible, CollapsibleContent, CollapsibleTrigger };
