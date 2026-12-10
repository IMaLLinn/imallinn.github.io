import 'giscus';
import { playSound } from './sound';

let pageListeners: AbortController | undefined;

document.addEventListener('astro:before-swap', () => pageListeners?.abort());

document.addEventListener('astro:page-load', () => {
  pageListeners?.abort();
  const body = document.querySelector<HTMLElement>('[data-article-body]');
  if (!body) return;
  pageListeners = new AbortController();
  const { signal } = pageListeners;

  const like = document.querySelector<HTMLButtonElement>('[data-article-like]');
  if (like) {
    const key = 'jude-like:' + like.dataset.articleLike;
    try { like.setAttribute('aria-pressed', String(localStorage.getItem(key) === 'on')); } catch {}
    like.addEventListener('click', () => {
      const pressed = like.getAttribute('aria-pressed') !== 'true';
      like.setAttribute('aria-pressed', String(pressed));
      like.classList.toggle('is-sparkling', pressed);
      try {
        if (pressed) localStorage.setItem(key, 'on');
        else localStorage.removeItem(key);
      } catch {}
      if (pressed) playSound('like');
    }, { signal });
  }

  const commentsTemplate = document.querySelector<HTMLTemplateElement>('template[data-comments]');
  const comments = commentsTemplate?.content.firstElementChild;
  if (commentsTemplate && comments) {
    const root = document.documentElement;
    const syncTheme = () => comments.setAttribute('theme', root.classList.contains('dark') ? 'dark' : 'light');
    syncTheme();
    // Giscus reads the current URL when mounted. Astro updates it after swapping the page.
    commentsTemplate.replaceWith(comments);
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    signal.addEventListener('abort', () => observer.disconnect(), { once: true });
  }

  for (const block of body.querySelectorAll<HTMLPreElement>('pre')) {
    const code = block.querySelector('code');
    if (!code || block.parentElement?.classList.contains('code-panel')) continue;
    const panel = document.createElement('div');
    panel.className = 'code-panel not-prose';
    const toolbar = document.createElement('div');
    toolbar.className = 'code-toolbar';
    const label = document.createElement('span');
    label.textContent = block.dataset.language ?? code.className.match(/language-([\w+-]+)/)?.[1] ?? 'text';
    block.tabIndex = 0;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = '复制';
    copy.setAttribute('aria-live', 'polite');
    let timer: number | undefined;
    copy.addEventListener('click', async () => {
      window.clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(code.textContent ?? '');
        if (signal.aborted) return;
        copy.textContent = '已复制';
        copy.dataset.copied = '';
      } catch {
        if (signal.aborted) return;
        copy.textContent = '复制失败';
      }
      timer = window.setTimeout(() => {
        copy.textContent = '复制';
        delete copy.dataset.copied;
      }, 1700);
    }, { signal });
    toolbar.append(label, copy);
    block.before(panel);
    panel.append(toolbar, block);
  }

  for (const table of body.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('table-scroll')) continue;
    const scroll = document.createElement('div');
    scroll.className = 'table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', '表格，可横向滚动');
    table.before(scroll);
    scroll.append(table);
  }

  const lightbox = document.querySelector<HTMLDialogElement>('[data-lightbox]');
  if (lightbox) {
    const boxImage = lightbox.querySelector('img')!;
    const caption = lightbox.querySelector<HTMLElement>('[data-image-caption]')!;
    const close = lightbox.querySelector<HTMLButtonElement>('[data-lightbox-close]')!;
    let focused: HTMLButtonElement | undefined;
    for (const image of body.querySelectorAll<HTMLImageElement>('img')) {
      if (image.closest('a, button')) continue;
      image.loading ||= 'lazy';
      const media = image.closest('picture') ?? image;
      const parent = media.parentElement;
      const description = image.title || image.alt;
      let figure = media.closest('figure');
      if (!figure && (parent === body || (parent?.tagName === 'P' && parent.childElementCount === 1 && !parent.textContent?.trim()))) {
        figure = document.createElement('figure');
        (parent === body ? media : parent).replaceWith(figure);
        figure.append(media);
      }
      let figureCaption = figure?.querySelector('figcaption');
      if (figure && !figureCaption && description && figure.querySelectorAll('img').length === 1) {
        figureCaption = document.createElement('figcaption');
        figureCaption.textContent = description;
        figure.append(figureCaption);
      }
      const zoom = document.createElement('button');
      zoom.className = 'image-zoom';
      zoom.type = 'button';
      zoom.setAttribute('aria-label', image.alt ? '放大图片：' + image.alt : '放大图片');
      zoom.setAttribute('aria-haspopup', 'dialog');
      media.replaceWith(zoom);
      zoom.append(media);
      zoom.addEventListener('click', () => {
        focused = zoom;
        boxImage.src = image.currentSrc || image.src;
        boxImage.alt = image.alt;
        caption.textContent = figureCaption?.textContent?.trim() || description;
        lightbox.showModal();
        close.focus();
      }, { signal });
    }
    close.addEventListener('click', () => lightbox.close(), { signal });
    lightbox.addEventListener('click', (event) => { if (event.target === lightbox) lightbox.close(); }, { signal });
    lightbox.addEventListener('close', () => focused?.focus({ preventScroll: true }), { signal });
  }

  const toc = document.querySelector<HTMLDetailsElement>('[data-toc]');
  if (!toc) return;
  const links = [...toc.querySelectorAll<HTMLAnchorElement>('a[data-heading]')];
  const sections = links.map((link) => document.getElementById(link.dataset.heading!));
  const compact = matchMedia('(width < 56.25rem)');
  const updateDisclosure = () => { toc.open = !compact.matches; };
  updateDisclosure();
  compact.addEventListener('change', updateDisclosure, { signal });
  toc.addEventListener('click', (event) => {
    if (compact.matches && event.target instanceof Element && event.target.closest('a[data-heading]') &&
        !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) toc.open = false;
  }, { signal });
  let scheduled = false;
  let active = -1;
  function scrollToActive() {
    const link = links[active];
    const list = link?.closest('ol');
    if (!list || !toc?.open) return;
    const bounds = list.getBoundingClientRect();
    const item = link.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }
  toc.addEventListener('toggle', scrollToActive, { signal });
  function syncToc() {
    scheduled = false;
    if (signal.aborted) return;
    let next = 0;
    const offset = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) + 1;
    for (let index = 0; index < sections.length; index++) {
      const heading = sections[index];
      if (heading && heading.getBoundingClientRect().top <= offset) next = index;
    }
    if (window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2) {
      // The last headings may never reach the top when the page runs out of room to scroll.
      const requested = links.findIndex((link) => link.hash === location.hash);
      const top = sections[requested]?.getBoundingClientRect().top;
      if (top !== undefined && top >= 0 && top < window.innerHeight) next = requested;
      else if (window.scrollY > 0) next = links.length - 1;
    }
    if (active === next) return;
    links[active]?.removeAttribute('aria-current');
    links[next].setAttribute('aria-current', 'location');
    active = next;
    scrollToActive();
  }
  function scheduleToc() {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(syncToc);
    }
  }
  window.addEventListener('scroll', scheduleToc, { signal, passive: true });
  window.addEventListener('hashchange', scheduleToc, { signal });
  window.addEventListener('popstate', scheduleToc, { signal });
  window.addEventListener('resize', scheduleToc, { signal });
  body.addEventListener('load', scheduleToc, { signal, capture: true });
  syncToc();
});
