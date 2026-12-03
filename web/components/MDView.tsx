import React from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { MarkdownAnchor, urlTransform } from "./MarkdownAnchor.tsx";
// Emphasis spellings that collide with code tokens are neutralised pre-parse:
// a lone `*` (globs) and `__` (dunders / Jest dirs) would otherwise pair up,
// swallow their own delimiters, and show the reader a path that does not exist.
// `**bold**` and `_italic_` survive — one spelling each. Same call already made
// for `~` via singleTilde:false; emphasis has no such option, hence the escape.
import { escapeCodeHostileEmphasis, breakLazyContinuation } from "../utils/markdownText.ts";
import { ISSUE_ID_RE } from "../utils/issues.ts";
import { IssueIdLink } from "./IssueIdLink.tsx";
// Linkifies RAW (un-backticked) iss_/bd_ ids in message text. People kept
// forgetting the backticks, so bare ids in prose stayed dead — a component
// override can't rewrite a plain text node, so this walks the hast instead.
// The same tight patterns as the code-span path keep placeholders (iss_xxx)
// from becoming dead links.
import { rehypeLinkifyIds } from "../utils/rehypeLinkifyIds.ts";
import { rehypeBrTags } from "../utils/rehypeBrTags.ts";
// Intrinsic dimensions for uploaded images, fed by the board load. Setting
// width/height on the <img> lets the browser reserve the aspect-ratio box
// before a lazy image loads — see the `img` renderer + web/utils/imageDims.ts.
import { getImageDims } from "../utils/imageDims.ts";
import { fullSizeHref } from "../utils/imagePrep.ts";
// @reusable-ui MDView — USE WHEN: rendering user- or CC-authored markdown text
//   (GFM + CJK-aware bold/strikethrough). INSTEAD OF: raw text or
//   dangerouslySetInnerHTML.
// CommonMark's flanking rules drop **bold** whose content is edged by CJK
// punctuation (a corner bracket / fullwidth paren), so it renders with literal
// asterisks. This maintained micromark-level extension fixes it at parse time —
// handling escapes / entities / multiple runs correctly, which a post-parse
// fixup cannot. Must come after remark-gfm (per its docs).
import remarkCjkFriendly from "remark-cjk-friendly";
// remark-cjk-friendly only fixes emphasis (** / *); its companion does the same
// for GFM strikethrough (~~) so a ~~struck~~ span jammed against CJK still renders.
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";

function MDViewImpl({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const cls = `md-body${className ? " " + className : ""}`;
  return (
    <div className={cls}>
      {/* remark-breaks turns single newlines into <br> instead of
          letting CommonMark collapse them to a space. Closer to what
          users type in the textarea expect to see — the "GitHub
          comment / chat" feel rather than strict CommonMark. */}
      <ReactMarkdown
        // singleTilde:false — GFM defaults to treating a SINGLE ~x~ as
        // strikethrough, so a message with two home-dir paths ("~/foo ... ~/bar")
        // strikes everything between them. Require the standard double ~~x~~ for
        // strikethrough instead, so bare ~/paths render literally.
        remarkPlugins={[
          [remarkGfm, { singleTilde: false }],
          remarkCjkFriendly,
          // singleTilde:false here TOO — this CJK strikethrough companion
          // registers its OWN micromark strikethrough tokenizer, which defaults
          // singleTilde back to true and re-enables single ~x~ striking,
          // overriding remark-gfm's option above (so a bare "~/foo ... ~/bar"
          // got struck again). Pass the same option to keep them in sync.
          [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
          remarkBreaks,
        ]}
        rehypePlugins={[rehypeBrTags, rehypeLinkifyIds]}
        urlTransform={urlTransform}
        components={{
          a: ({ node, ...props }) => {
            // A raw bd_ id (or a hand-written /board/ link) points at an
            // in-app board route. Render it as a plain anchor so the app's
            // global click-interceptor does a same-tab SPA navigation — the
            // same behaviour as the sidebar's board links — rather than
            // MarkdownAnchor's target=_blank, which full-reloads the SPA in a
            // new tab. Everything else stays on MarkdownAnchor.
            const href = typeof props.href === "string" ? props.href : "";
            if (href.startsWith("/board/")) {
              return <a {...props} className="md-board-link" />;
            }
            return <MarkdownAnchor {...props} />;
          },
          // remark-gfm parses tables into a bare <table>. dt's columns are
          // narrow, so wrap it in a horizontally-scrollable box (with a
          // scroll-shadow hint) instead of letting a wide table blow out the
          // layout. See .md-table-wrap in style.css.
          table: ({ node, ...props }) => (
            <div className="md-table-wrap">
              <table {...props} />
            </div>
          ),
          // An issue id in a code span becomes a link into the tracker. Written
          // as a code span deliberately: the bare-text form turns up in
          // sentences ABOUT the format, and linkifying those would make the
          // convention impossible to document. CC is told this in the MCP
          // instructions, so it writes ids knowing they become clickable —
          // otherwise it sends titles and the user has to go hunting.
          code: ({ node, className, children, ...props }) => {
            const text = String(children ?? "");
            if (!className && ISSUE_ID_RE.test(text)) {
              // Rendered by its own component because resolving the id to a
              // title takes a hook, and this component map is rebuilt on every
              // render — a hook here would lose its state each time.
              return <IssueIdLink id={text} />;
            }
            return (
              <code className={className} {...props}>
                {children}
              </code>
            );
          },
          // Images are the single biggest thing a long board holds in memory,
          // and nothing about that is visible from the file sizes. A screenshot
          // costs width × height × 4 bytes once decoded, regardless of how well
          // the PNG compressed: the general board's 163 attachments are 43 MB on
          // disk and ~1.9 GB decoded. Measured 2026-07-29 with that tab sitting
          // at 986 MB while its JS heap was only 123 MB — the rest was pixels.
          //
          // loading="lazy" is what keeps that off the heap: images below the
          // fold are never fetched or decoded, and the browser is free to drop
          // ones that scroll far away. decoding="async" keeps the decode off the
          // main thread so a big screenshot cannot stall the thread mid-scroll.
          //
          // width/height (intrinsic px, from the board's image_dims payload)
          // give the browser an aspect ratio to reserve the image's box BEFORE
          // it lazily loads. Without it a lazy image's height jumps ~0 -> real
          // on load, and the chat scroller (overflow-anchor:none) does not
          // compensate, so everything below shifts. CSS keeps it responsive:
          // `.md-body img { max-width:100%; height:auto }` scales it to the
          // container while the attributes hold the aspect box. Non-upload URLs
          // (no dims) keep their current unreserved behavior.
          img: ({ node, ...props }) => {
            const dims =
              typeof props.src === "string"
                ? getImageDims(props.src)
                : undefined;
            const img = (
              <img
                {...props}
                {...(dims ? { width: dims.w, height: dims.h } : {})}
                loading="lazy"
                decoding="async"
              />
            );
            // Tap/click opens the full-resolution image in a NEW TAB. On mobile
            // this hands off to the browser's native image viewer (pinch-zoom,
            // save), which is friendlier on a small screen than an in-app modal.
            // A drag (thread scroll) never fires the anchor's click, so this
            // does not fight scrolling. Only when we actually have a URL.
            // An upload links with ?full=1: the broker then redirects to the
            // kept original (pre-downscale, or the HEIC on Safari) when there
            // is one, and otherwise serves this same image.
            return typeof props.src === "string" ? (
              <a
                href={fullSizeHref(props.src)}
                target="_blank"
                rel="noopener noreferrer"
                className="md-img-link"
              >
                {img}
              </a>
            ) : (
              img
            );
          },
        }}
      >
        {/* breakLazyContinuation: an unindented line right after a bullet
            or quote starts its own paragraph instead of being glued onto it. */}
        {escapeCodeHostileEmphasis(breakLazyContinuation(text))}
      </ReactMarkdown>
    </div>
  );
}

// Memoized: a thread renders one MDView per message. Without memo, ANY
// parent re-render (e.g. a single keystroke in the board's textarea, which
// updates the parent's draft state) re-parses every message's markdown —
// measured at 250ms+ per keystroke on a long conversation. `text` and
// `className` are the only props and both are primitives, so React's
// default shallow prop comparison is exactly what we want here.
export const MDView = React.memo(MDViewImpl);
