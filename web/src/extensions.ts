/** What Markdown Studio adds to or changes in the Crepe editor. */
import { codeBlockConfig } from "@milkdown/kit/component/code-block";
import { editorViewOptionsCtx } from "@milkdown/kit/core";
import type { Ctx } from "@milkdown/kit/ctx";
import { uploadConfig } from "@milkdown/kit/plugin/upload";
import { imageSchema } from "@milkdown/kit/preset/commonmark";
import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $view } from "@milkdown/kit/utils";
import { splitListItem } from "prosemirror-schema-list";
import type { EditorOptions } from "./editor";
import { renderMermaid } from "./mermaid";

/** Adds Mermaid diagrams to the code block previews. */
export function configureCodeBlocks(ctx: Ctx) {
  ctx.update(codeBlockConfig.key, (config) => ({
    ...config,
    renderPreview: (language, content, apply) => {
      if (language.toLowerCase() !== "mermaid" || !content.trim()) {
        return config.renderPreview(language, content, apply);
      }
      // Returning nothing shows a placeholder until `apply` is called.
      void renderMermaid(content).then(apply);
    },
  }));
}

/**
 * Blocks with a preview (diagrams, formulas) show only the preview, except
 * those that appear while the user is working in the editor.
 */
export const previewUnlessEditing = (root: HTMLElement) => (ctx: Ctx) => {
  ctx.update(codeBlockConfig.key, (config) =>
    Object.defineProperty({ ...config }, "previewOnlyByDefault", {
      enumerable: true,
      get: () => !root.contains(root.ownerDocument.activeElement),
    }),
  );
};

/** Enter at the end of a done task starts a task that is not done. */
export function configureLists(ctx: Ctx) {
  ctx.update(editorViewOptionsCtx, (options) => ({
    ...options,
    handleKeyDown: (view, event) => {
      if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || view.composing) return false;
      const { $from, empty } = view.state.selection;
      if (!empty || $from.depth < 2 || $from.parentOffset !== $from.parent.content.size) return false;
      const item = $from.node(-1);
      if (item.type.name !== "list_item" || item.attrs.checked !== true || !$from.parent.content.size) return false;
      return splitListItem(item.type, { ...item.attrs, checked: false })(view.state, view.dispatch);
    },
  }));
}

/** Pasted and dropped images are saved next to the document. */
export function configureUpload(ctx: Ctx, { uploadImage, onError }: EditorOptions) {
  ctx.update(uploadConfig.key, (config) => ({
    ...config,
    uploader: async (files, schema) => {
      const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
      const nodes = await Promise.all(
        images.map(async (file) => {
          try {
            // Without somewhere to save it, an image cannot be referred to.
            if (!uploadImage) return [];
            const src = await uploadImage(file);
            const alt = file.name.replace(/\.[^.]*$/, "");
            return [schema.nodes.image!.create({ src, alt })];
          } catch (error) {
            onError?.(`Could not save ${file.name}: ${error instanceof Error ? error.message : error}`);
            return [];
          }
        }),
      );
      return nodes.flat();
    },
  }));
}

/** Shows local images through the server while the document keeps their path. */
export const imageView = (resolve: (src: string) => string) =>
  $view(imageSchema.node, () => (initial) => {
    const dom = document.createElement("img");
    const show = ({ attrs }: typeof initial) => {
      const url = attrs.src ? resolve(attrs.src) : "";
      if (dom.getAttribute("src") !== url) dom.setAttribute("src", url);
      dom.alt = attrs.alt;
      dom.title = attrs.title;
    };
    show(initial);
    return {
      dom,
      update: (node) => {
        if (node.type !== initial.type) return false;
        show(node);
        return true;
      },
    };
  });

/** Replaces a selected block with a text cursor at its end, if it has text. */
function collapse(view: EditorView) {
  const selection = view.state.selection;
  if (!(selection instanceof NodeSelection)) return;
  const end = selection.from + selection.node.nodeSize;
  const cursor = TextSelection.findFrom(view.state.doc.resolve(end), -1, true);
  if (cursor && cursor.from > selection.from) view.dispatch(view.state.tr.setSelection(cursor));
}

/**
 * The block handle selects its block when pressed, to know what to drag; it
 * keeps its own copy of that selection for the drag. The visible selection is
 * replaced by a cursor straight away, and again after a drop, which selects the
 * moved block.
 */
export function quietBlockHandle(root: HTMLElement, view: EditorView) {
  const onHandle = (event: Event) => event.target instanceof Element && !!event.target.closest(".milkdown-block-handle");
  root.addEventListener(
    "mousedown",
    (event) => {
      if (!onHandle(event)) {
        // In case the end of an earlier drag went unreported.
        root.classList.remove("handle-held");
        return;
      }
      // No selection is shown while the handle is held or dragged.
      root.classList.add("handle-held");
      // After the handle's own handler and the browser's default action, which
      // in Firefox takes focus away from the editor and leaves the block shown
      // as selected.
      setTimeout(() => {
        view.focus();
        collapse(view);
        if (!view.hasFocus()) getSelection()?.removeAllRanges();
      });
    },
    true,
  );
  const release = () => {
    collapse(view);
    root.classList.remove("handle-held");
  };
  const later = () => setTimeout(release, 80);
  view.dom.addEventListener("drop", later);
  root.addEventListener("dragend", later, true);
  // A click without a drag ends with `mouseup`; a drag swallows it.
  addEventListener("mouseup", () => root.classList.contains("handle-held") && later());
  addEventListener("keydown", () => root.classList.remove("handle-held"), true);
}
