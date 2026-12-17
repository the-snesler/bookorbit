import { createWriteStream } from 'fs';

import { ZipArchive } from 'archiver';

import type { ComicDirection } from './comic-policy';
import type { RenderedComicPage } from './comic-page-render';

// Fixed so that the same pages always make the same archive, byte for byte.
const ZIP_ENTRY_DATE = new Date(Date.UTC(1980, 0, 1, 0, 0, 0));
const MODIFIED = '2000-01-01T00:00:00Z';

export interface ComicEpubManifest {
  /** A uuid; derive it from the inputs so the archive stays reproducible. */
  identifier: string;
  title: string;
  language: string;
  direction: ComicDirection;
  /** Wraps each image in a KoboSpan, in case Nickel needs one to report where the reader is. */
  koboSpans: boolean;
}

export interface ComicEpubPage extends RenderedComicPage {
  name: string;
}

const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

// Characters XML 1.0 cannot hold at all, which a ComicInfo title may still carry.
// eslint-disable-next-line no-control-regex
const XML_INVALID_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function escapeXml(value: string): string {
  return value
    .replace(XML_INVALID_CHARACTERS, '')
    .replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]!);
}

function pageXhtml(page: ComicEpubPage, index: number, koboSpans: boolean): string {
  const image = `<img src="../images/${page.name}.jpg" alt="" width="${page.width}" height="${page.height}"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
<title>${index + 1}</title>
<meta name="viewport" content="width=${page.width}, height=${page.height}"/>
<style>html,body{margin:0;padding:0;width:${page.width}px;height:${page.height}px;overflow:hidden;background:#fff}img{display:block;width:${page.width}px;height:${page.height}px}</style>
</head>
<body>${koboSpans ? `<span class="koboSpan" id="kobo.1.1">${image}</span>` : image}</body>
</html>
`;
}

function packageOpf(manifest: ComicEpubManifest, pageNames: readonly string[]): string {
  const items = pageNames
    .map(
      (name, index) =>
        `    <item id="img-${name}" href="images/${name}.jpg" media-type="image/jpeg"${index === 0 ? ' properties="cover-image"' : ''}/>\n` +
        `    <item id="${name}" href="pages/${name}.xhtml" media-type="application/xhtml+xml"/>`,
    )
    .join('\n');
  const spine = pageNames.map((name) => `    <itemref idref="${name}"/>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${escapeXml(manifest.language)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:${escapeXml(manifest.identifier)}</dc:identifier>
    <dc:title>${escapeXml(manifest.title)}</dc:title>
    <dc:language>${escapeXml(manifest.language)}</dc:language>
    <meta property="dcterms:modified">${MODIFIED}</meta>
    <meta property="rendition:layout">pre-paginated</meta>
    <meta property="rendition:spread">none</meta>
    <meta property="rendition:orientation">auto</meta>
    ${pageNames.length ? `<meta name="cover" content="img-${pageNames[0]}"/>` : ''}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${items}
  </manifest>
  <spine page-progression-direction="${manifest.direction}">
${spine}
  </spine>
</package>
`;
}

function navXhtml(manifest: ComicEpubManifest, firstPage: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${escapeXml(manifest.title)}</title></head>
<body>
<nav epub:type="toc"><ol><li><a href="pages/${firstPage}.xhtml">${escapeXml(manifest.title)}</a></li></ol></nav>
</body>
</html>
`;
}

/**
 * Writes a fixed-layout EPUB3 with one page per image. Pages are taken one at a time, so memory holds
 * a single rendered page whatever the length of the book. The package document comes last, once every
 * page's size is known.
 */
export async function writeComicEpub(outPath: string, manifest: ComicEpubManifest, pages: AsyncIterable<ComicEpubPage>): Promise<{ pages: number }> {
  const output = createWriteStream(outPath, { flags: 'wx' });
  const archive = new ZipArchive({ store: true });
  const closed = new Promise<void>((resolve, reject) => {
    output.once('close', resolve);
    const fail = (error: Error) => {
      archive.abort();
      output.destroy();
      reject(error);
    };
    output.once('error', fail);
    archive.once('error', fail);
  });
  closed.catch(() => undefined);
  archive.pipe(output);

  const add = async (data: string | Buffer, name: string) => {
    const written = new Promise<void>((resolve) => archive.once('entry', () => resolve()));
    archive.append(typeof data === 'string' ? Buffer.from(data, 'utf-8') : data, { name, date: ZIP_ENTRY_DATE });
    await Promise.race([
      written,
      closed.then(() => {
        throw new Error('EPUB archive closed before the entry was written');
      }),
    ]);
  };

  try {
    await add('application/epub+zip', 'mimetype');
    await add(CONTAINER_XML, 'META-INF/container.xml');
    const names: string[] = [];
    for await (const page of pages) {
      await add(page.data, `OEBPS/images/${page.name}.jpg`);
      await add(pageXhtml(page, names.length, manifest.koboSpans), `OEBPS/pages/${page.name}.xhtml`);
      names.push(page.name);
    }
    if (names.length === 0) throw new Error('Comic has no pages');
    await add(navXhtml(manifest, names[0]), 'OEBPS/nav.xhtml');
    await add(packageOpf(manifest, names), 'OEBPS/content.opf');
    await archive.finalize();
    await closed;
    return { pages: names.length };
  } catch (error) {
    archive.abort();
    output.destroy();
    throw error;
  }
}
