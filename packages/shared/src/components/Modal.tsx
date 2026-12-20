/**
 * Accessible modal dialog built on @radix-ui/react-dialog.
 *
 * Provides: focus trapping, Escape key dismiss, body scroll lock,
 * portal rendering, and full ARIA support. A click on the backdrop closes
 * the dialog only with `dismissOnBackdrop`: the centered layout's Content
 * covers the whole viewport to centre the panel, so to Radix no click is
 * ever "outside" it.
 *
 * Focus return: Radix sends closing focus to a `Dialog.Trigger`, which this
 * component doesn't use, so without help focus would land on <body>. We
 * remember whatever was focused when the dialog opened (the button that
 * opened it) and put focus back there on close; `returnFocusTo` overrides
 * that when the opener isn't the right place to land.
 */
import { useEffect, useRef, type RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** Accessible title — announced by screen readers. */
  title: string;
  children: React.ReactNode;
  /** Full-screen takeover (e.g. Batch Scan) vs centered panel (default). */
  fullScreen?: boolean;
  /** A wider centered panel, for reading (a preview) rather than a prompt. */
  wide?: boolean;
  /** Close on a click on the dimmed backdrop around the centered panel. For
   *  something read and dismissed (a preview), not a prompt that needs an
   *  answer. */
  dismissOnBackdrop?: boolean;
  /** Where focus goes on close. Defaults to the element focused when the
   *  dialog opened. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** Runs before Escape closes the dialog. Call `event.preventDefault()` to
   *  keep it open, e.g. when Escape should close something inside it first. */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}

export default function Modal({
  open,
  onClose,
  title,
  children,
  fullScreen = false,
  wide = false,
  dismissOnBackdrop = false,
  returnFocusTo,
  onEscapeKeyDown,
}: ModalProps) {
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) openerRef.current = document.activeElement as HTMLElement | null;
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        {/* Always rendered: Radix locks page scroll from the Overlay, not from
            the Content. Without it a full-screen dialog left the page behind
            scrollable, with its scrollbar showing beside the dialog's own. */}
        <Dialog.Overlay
          className={
            fullScreen
              ? 'fixed inset-0 z-50 bg-body'
              : 'fixed inset-0 z-50 bg-body-translucent backdrop-blur-sm'
          }
        />
        <Dialog.Content
          className={
            fullScreen
              ? 'fixed inset-0 z-50 bg-body flex flex-col'
              : 'fixed inset-0 z-50 flex items-center justify-center pointer-events-none'
          }
          aria-label={title}
          aria-modal="true"
          // No description: the title names the dialog. Radix asks for this
          // to be said explicitly, else it warns on every open.
          aria-describedby={undefined}
          onEscapeKeyDown={onEscapeKeyDown}
          // A click, not a press: closing on the press would let the release
          // land on whatever is under the pointer once the dialog is gone.
          onClick={
            dismissOnBackdrop && !fullScreen
              ? (event) => { if (event.target === event.currentTarget) onClose(); }
              : undefined
          }
          onCloseAutoFocus={(event) => {
            const target = returnFocusTo?.current ?? openerRef.current;
            if (target && target !== document.body && document.contains(target)) {
              event.preventDefault();
              target.focus();
            }
          }}
        >
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          {fullScreen ? (
            children
          ) : (
            <div className={`bg-body w-full ${wide ? 'max-w-2xl' : 'max-w-sm'} max-h-[85vh] flex flex-col rounded-lg pointer-events-auto shadow-2xl`}>
              {children}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export { Dialog };
