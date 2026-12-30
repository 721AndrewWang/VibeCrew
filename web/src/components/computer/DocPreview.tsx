import { useEffect, useState } from 'react';
import type { DocPreviewInfo } from '../../../../shared/types';
import { api } from '../../api';
import { fromServer, tr } from '../../i18n';

/**
 * Word, PowerPoint and PDF files as page images, one under the other. The server renders them
 * (server/docPreview); `version` changes when the file changed on disk, which loads it again while
 * the current pages stay on screen. Give it a `key` per file, so another file starts from nothing.
 * With `onPick`, each page is a button that attaches it to the message being written.
 */
export function DocPreview({
  projectId,
  path,
  version,
  onPick,
}: {
  projectId: string;
  path: string;
  version: number;
  /** Called with a page the user clicked, to attach it to the message being written. */
  onPick?: (page: number, info: DocPreviewInfo) => void;
}) {
  const [info, setInfo] = useState<DocPreviewInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the signal to load the file again
  useEffect(() => {
    let current = true;
    setLoading(true);
    api
      .docPreview(projectId, path)
      .then((i) => {
        if (!current) return;
        setInfo(i);
        setError(null);
      })
      .catch((e: Error) => {
        if (!current) return;
        setInfo(null);
        setError(e.message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    // A slower answer for an earlier file or version must not replace a newer one.
    return () => {
      current = false;
    };
  }, [projectId, path, version]);

  return (
    <div className="doc-preview">
      {loading && (
        <div className="doc-preview-status" role="status">
          <span className="spinner" aria-hidden /> {info ? tr('Updating pages…') : tr('Rendering pages…')}
        </div>
      )}
      {error && !loading && (
        <div className="doc-preview-error" role="alert">
          {fromServer(error)}
        </div>
      )}
      {info?.truncated && <p className="doc-preview-note">{tr('Showing the first {pages} of {total} pages.', { pages: info.pages, total: info.totalPages })}</p>}
      {info?.sizes.map((size, i) => {
        const n = i + 1;
        return (
          <figure className="doc-page" key={`${info.key}-${n}`}>
            {onPick ? (
              <button type="button" className="doc-page-pick" aria-label={tr('Attach page {n} to your message', { n })} title={tr('Attach this page to your message')} onClick={() => onPick(n, info)}>
                <img src={api.docPageUrl(info.key, n)} alt={tr('Page {n}', { n })} width={size.w} height={size.h} loading="lazy" decoding="async" />
              </button>
            ) : (
              <img src={api.docPageUrl(info.key, n)} alt={tr('Page {n}', { n })} width={size.w} height={size.h} loading="lazy" decoding="async" />
            )}
            <figcaption>{tr('Page {n} of {total}', { n, total: info.totalPages })}</figcaption>
          </figure>
        );
      })}
    </div>
  );
}
