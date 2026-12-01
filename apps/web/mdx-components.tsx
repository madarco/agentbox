import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Callout as FdCallout } from 'fumadocs-ui/components/callout';
import type { ComponentProps } from 'react';
import { Figure } from '@/components/figure';
import { Px } from '@/components/pixel/px';
import type { MDXComponents } from 'mdx/types';

const WARN = new Set(['warn', 'warning', 'error']);

/**
 * Fumadocs' callout with the design's pixel icons: the `head` sprite for notes
 * (info, tip, idea, success and untyped ones), the `key` for warnings and errors.
 */
function Callout({ type, icon, className, ...props }: ComponentProps<typeof FdCallout>) {
  const warn = type !== undefined && WARN.has(type);
  return (
    <FdCallout
      type={type}
      icon={icon ?? <Px name={warn ? 'key' : 'head'} className="agb-callout-ico" />}
      className={['agb-callout', warn ? 'agb-callout-warn' : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
      {...props}
    />
  );
}

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    Callout,
    Figure,
    ...components,
  };
}
