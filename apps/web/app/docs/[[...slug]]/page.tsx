import { source } from '@/lib/source';
// From the notebook layout, the one app/docs/layout.tsx renders.
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  PageFooter,
} from 'fumadocs-ui/layouts/notebook/page';
import type { Node } from 'fumadocs-core/page-tree';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { getMDXComponents } from '@/mdx-components';
import { SITE } from '@/lib/site';
import { HeroField } from '@/components/pixel/hero-field';
import { DocFoot, DocScene } from '@/components/pixel/px';
import { PageActions } from '@/components/page-actions';

// The sidebar groups are folders in the page tree (one `meta.json` each). A
// page's group is the top-level folder that holds it.
function groupForUrl(url: string): string | undefined {
  const holds = (node: Node): boolean =>
    node.type === 'page'
      ? node.url === url
      : node.type === 'folder' && (node.index?.url === url || node.children.some(holds));
  const group = source.pageTree.children.find((node) => node.type === 'folder' && holds(node));
  return typeof group?.name === 'string' ? group.name : undefined;
}

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const group = groupForUrl(page.url);

  return (
    // The page's own footer goes after the previous/next links, so Fumadocs'
    // footer is rendered here rather than by DocsPage.
    <DocsPage toc={page.data.toc} full={page.data.full} footer={{ enabled: false }}>
      <div className="agb-hero">
        <HeroField />
        <div className="agb-hero-text">
          <nav className="agb-crumbs" aria-label="Breadcrumb">
            <a href="/docs">Docs</a>
            {group ? (
              <>
                <span className="sep">/</span>
                <span>{group}</span>
              </>
            ) : null}
            <span className="sep">/</span>
            <span className="cur">{page.data.title}</span>
          </nav>
          <DocsTitle>{page.data.title}</DocsTitle>
          <DocsDescription>{page.data.description}</DocsDescription>
          <PageActions
            markdownUrl={page.url === '/docs' ? '/docs.md' : `${page.url}.md`}
            pageUrl={`${SITE.url}${page.url}`}
          />
        </div>
        <DocScene />
      </div>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
      <PageFooter className="agb-pgnav" />
      <DocFoot />
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const title = page.data.title;
  const description = page.data.description;

  // Per-page dynamic OG image, served by app/docs-og/[...slug]/route.tsx. The
  // URL mirrors the shape produced by that route's generateStaticParams (the
  // page slug plus a synthetic "image.png" segment). metadataBase resolves it
  // to an absolute URL for the tags.
  const ogUrl = `/docs-og/${[...(params.slug ?? []), 'image.png'].join('/')}`;

  // Re-specify siteName + image: Next shallowly merges the `openGraph`/`twitter`
  // keys, so a page-level object replaces the root defaults rather than deep-
  // merging into them.
  return {
    title,
    description,
    alternates: { canonical: page.url },
    openGraph: {
      type: 'article',
      siteName: SITE.name,
      url: `${SITE.url}${page.url}`,
      title,
      description,
      images: [{ url: ogUrl, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [ogUrl],
      creator: SITE.twitterCreator,
    },
  };
}
