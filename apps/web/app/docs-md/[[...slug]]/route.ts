import { notFound } from 'next/navigation';
import { source } from '@/lib/source';

// A docs page as Markdown, for agents and the page's "Copy page" menu. Reached
// as `/docs/<slug>.md` through the rewrite in next.config.mjs.
export const revalidate = false;

export async function GET(_req: Request, props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  const page = source.getPage(slug);
  if (!page) notFound();

  // The raw source starts with the frontmatter, which the heading below replaces.
  const raw = await page.data.getText('raw');
  const body = raw.replace(/^---\n[\s\S]*?\n---\n/, '');
  const head = `# ${page.data.title}\n\n${page.data.description ? `${page.data.description}\n\n` : ''}`;
  return new Response(head + body.trim() + '\n', {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  });
}

export function generateStaticParams() {
  return source.generateParams();
}
