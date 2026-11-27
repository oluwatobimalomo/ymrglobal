export function addBlogArticleToc(article) {
  const body = article?.querySelector('.article-body');
  if (!body) return;

  const headings = [...body.querySelectorAll('h2')].filter((heading) => heading.textContent.trim());
  if (headings.length < 3) return;

  const usedIds = new Set();
  const items = headings.map((heading) => {
    const baseId = heading.textContent
      .trim()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'section';
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) id = `${baseId}-${suffix++}`;
    usedIds.add(id);
    heading.id = id;
    return { id, label: heading.textContent.trim() };
  });

  const reader = document.createElement('div');
  reader.className = 'article-reader';

  const toc = document.createElement('details');
  toc.className = 'article-toc';
  toc.open = !window.matchMedia('(max-width: 680px)').matches;

  const summary = document.createElement('summary');
  summary.textContent = 'In this story';

  const nav = document.createElement('nav');
  nav.setAttribute('aria-label', 'Article contents');
  const list = document.createElement('ol');
  for (const item of items) {
    const entry = document.createElement('li');
    const link = document.createElement('a');
    link.href = `#${item.id}`;
    link.textContent = item.label;
    entry.append(link);
    list.append(entry);
  }
  nav.append(list);
  toc.append(summary, nav);

  body.before(reader);
  reader.append(toc, body);
}
