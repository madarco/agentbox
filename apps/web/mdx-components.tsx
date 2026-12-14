import defaultMdxComponents from 'fumadocs-ui/mdx';
import { Callout as FdCallout } from 'fumadocs-ui/components/callout';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import type { ComponentProps } from 'react';
import { Figure } from '@/components/figure';
import { Px } from '@/components/pixel/px';
import { ViaApp, ViaCli, ViaSwitch, ViaWeb } from '@/components/via';
import type { MDXComponents } from 'mdx/types';

/**
 * Fumadocs' callout with the design's pixel icons: the `head` sprite for notes
 * (info, tip, idea, success and untyped ones), the `key` for warnings and
 * errors. Errors keep their own red so they read as more than a warning.
 */
function Callout({ type, icon, className, ...props }: ComponentProps<typeof FdCallout>) {
  const tone =
    type === 'error'
      ? 'agb-callout-error'
      : type === 'warn' || type === 'warning'
        ? 'agb-callout-warn'
        : '';
  return (
    <FdCallout
      type={type}
      icon={icon ?? <Px name={tone ? 'key' : 'head'} className="agb-callout-ico" />}
      className={['agb-callout', tone, className ?? ''].filter(Boolean).join(' ')}
      {...props}
    />
  );
}

export function getMDXComponents(components?: MDXComponents): MDXComponents {
  return {
    ...defaultMdxComponents,
    Callout,
    Figure,
    Tab,
    Tabs,
    ViaApp,
    ViaCli,
    ViaSwitch,
    ViaWeb,
    ...components,
  };
}
