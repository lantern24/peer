type StickyItem = {
  element: HTMLElement;
  instance: {
    getAdvancedStickySpecs: () =>
      { topOffset: number; height: number } | undefined;
  };
};

type ScrollHostInstance = {
  getRenderedItems: () => readonly StickyItem[];
};

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest("button, a, input, textarea, select, [role='button']"),
  );
}

function setImportantTop(element: HTMLElement, value: number): void {
  const px = Math.round(value * 100) / 100 || 0;
  const current = element.style.top;
  if (
    current !== "" &&
    element.style.getPropertyPriority("top") === "important" &&
    Math.abs(parseFloat(current) - px) <= 0.01
  ) {
    return;
  }
  element.style.setProperty("top", `${px}px`, "important");
}

/**
 * Replaces native wide-element scrolling on `.code-view` with a clipped
 * viewport driven by a narrow native scrollbar rail.
 *
 * On macOS WKWebView, any wide `overflow-y: auto` container is promoted into
 * a CoreAnimation tiled IOSurface backing store that grows by hundreds of
 * megabytes as long diffs scroll. Clipping `.code-view` keeps its content in
 * the window framebuffer while preserving native scrollbar chrome, wheel/key
 * scrolling, programmatic `scrollTop`/`scrollTo`, and sticky file headers.
 */
export function attachZeroTileScrollHost(
  root: HTMLElement,
  scrollbar: HTMLElement,
  spacer: HTMLElement,
  getInstance: () => ScrollHostInstance | undefined,
): () => void {
  let virtualScrollTop = 0;
  let lastDispatchedTop = 0;
  let lastBarTop = 0;
  let lastSpacerHeight = -1;
  let lastStickyOffsetMargin = Number.NaN;
  let lastStickyOffsetEl: HTMLElement | null = null;
  let lastFooterTop = Number.NaN;
  let lastFooterEl: HTMLElement | null = null;
  let cachedClientHeight = root.clientHeight;
  let cachedFooterHeight = 0;
  let observedFooter: HTMLElement | null = null;
  const lastHeaderOffsets = new WeakMap<HTMLElement, number>();
  const cachedHeaderEls = new WeakMap<HTMLElement, HTMLElement>();
  const cachedHeaderHeights = new WeakMap<HTMLElement, number>();
  let notifyQueued = false;

  const findContainer = (): HTMLElement | null => {
    for (const child of root.children) {
      if (
        child instanceof HTMLElement &&
        !child.hasAttribute("data-code-view-header") &&
        !child.hasAttribute("data-code-view-footer")
      ) {
        return child;
      }
    }
    return null;
  };

  const findFooter = (): HTMLElement | null =>
    root.querySelector<HTMLElement>(":scope > [data-code-view-footer]");

  const readLayout = () => {
    const container = findContainer();
    const stickyOffset =
      container?.children[0] instanceof HTMLElement
        ? container.children[0]
        : null;
    const stickyContainer =
      container?.children[1] instanceof HTMLElement
        ? container.children[1]
        : null;
    const footer = findFooter();
    const pagedScrollHeight = container
      ? parseFloat(container.style.height) || 0
      : 0;
    const marginTop = container
      ? parseFloat(container.style.marginTop) || 0
      : 0;
    const marginBottom = container
      ? parseFloat(container.style.marginBottom) || 0
      : 0;
    const footerHeight = footer ? cachedFooterHeight : 0;
    const totalHeight =
      marginTop + pagedScrollHeight + marginBottom + footerHeight;
    return {
      container,
      stickyOffset,
      stickyContainer,
      footer,
      pagedScrollHeight,
      marginTop,
      marginBottom,
      totalHeight,
    };
  };

  const syncSpacerHeight = (totalHeight?: number): number => {
    const height = totalHeight ?? readLayout().totalHeight;
    if (height !== lastSpacerHeight) {
      lastSpacerHeight = height;
      spacer.style.height = `${height}px`;
    }
    return height;
  };

  const viewportHeight = (): number => {
    if (cachedClientHeight <= 0) cachedClientHeight = root.clientHeight;
    return cachedClientHeight;
  };

  const getMaxScroll = (totalHeight?: number): number =>
    Math.max(0, (totalHeight ?? syncSpacerHeight()) - viewportHeight());

  const syncVisualPosition = () => {
    const layout = readLayout();
    const totalHeight = layout.totalHeight;
    const maxScroll = Math.max(0, totalHeight - viewportHeight());
    if (virtualScrollTop > maxScroll) {
      virtualScrollTop = maxScroll;
    }

    const stickyTop = layout.stickyOffset
      ? parseFloat(layout.stickyOffset.style.height) || 0
      : 0;
    const stickyOffsetMargin = layout.marginTop - virtualScrollTop;
    const footerTop =
      layout.marginTop +
      layout.pagedScrollHeight +
      layout.marginBottom -
      virtualScrollTop;

    // Phase 1 (reads only): compute header sticky offsets using cached heights
    // before mutating any inline styles so we never force a sync layout.
    const instance = getInstance();
    const rendered = (instance?.getRenderedItems() ?? []) as StickyItem[];
    let headerUpdates: [HTMLElement, number][] | undefined;
    if (rendered.length > 0) {
      const firstSpecs = rendered[0].instance.getAdvancedStickySpecs();
      const pageOffset = firstSpecs
        ? Math.max(0, firstSpecs.topOffset - stickyTop)
        : 0;
      const logicalScrollTop = virtualScrollTop + pageOffset;

      for (const item of rendered) {
        let headerEl = cachedHeaderEls.get(item.element);
        let headerReplaced = false;
        if (!headerEl || !headerEl.isConnected) {
          const found =
            item.element.shadowRoot?.querySelector<HTMLElement>(
              "[data-diffs-header][data-sticky]",
            ) ?? null;
          if (found) {
            cachedHeaderEls.set(item.element, found);
            headerEl = found;
            headerReplaced = true;
          } else {
            cachedHeaderEls.delete(item.element);
            headerEl = undefined;
          }
        }
        if (!headerEl) continue;

        const specs = item.instance.getAdvancedStickySpecs();
        let headerOffset = 0;
        if (specs) {
          const itemTopInViewport =
            layout.marginTop + specs.topOffset - logicalScrollTop;
          if (itemTopInViewport < 0) {
            let headerHeight = cachedHeaderHeights.get(headerEl);
            if (headerHeight === undefined) {
              headerHeight =
                headerEl.offsetHeight > 0 ? headerEl.offsetHeight : 45;
              cachedHeaderHeights.set(headerEl, headerHeight);
            }
            headerOffset = Math.min(
              -itemTopInViewport,
              Math.max(0, specs.height - headerHeight),
            );
          }
        }
        const roundedOffset = Math.round(headerOffset * 100) / 100 || 0;
        if (
          headerReplaced ||
          lastHeaderOffsets.get(headerEl) !== roundedOffset ||
          headerEl.style.getPropertyPriority("top") !== "important" ||
          Math.abs((parseFloat(headerEl.style.top) || 0) - roundedOffset) > 0.01
        ) {
          lastHeaderOffsets.set(headerEl, roundedOffset);
          (headerUpdates ??= []).push([headerEl, roundedOffset]);
        }
      }
    }

    // Phase 2 (writes only): apply spacer, viewport offset, footer, and headers
    // via non-inherited `top` styles so descendant code tokens are never marked
    // style-dirty during scrolling.
    if (totalHeight !== lastSpacerHeight) {
      lastSpacerHeight = totalHeight;
      spacer.style.height = `${totalHeight}px`;
    }
    if (Math.abs(lastBarTop - virtualScrollTop) > 0.5) {
      lastBarTop = virtualScrollTop;
      scrollbar.scrollTop = virtualScrollTop;
    }
    if (layout.stickyOffset) {
      const px = Math.round(stickyOffsetMargin * 100) / 100 || 0;
      if (
        layout.stickyOffset !== lastStickyOffsetEl ||
        px !== lastStickyOffsetMargin
      ) {
        lastStickyOffsetEl = layout.stickyOffset;
        lastStickyOffsetMargin = px;
        layout.stickyOffset.style.marginTop = `${px}px`;
      }
    }
    if (layout.footer) {
      const px = Math.round(footerTop * 100) / 100 || 0;
      if (
        layout.footer !== lastFooterEl ||
        px !== lastFooterTop ||
        layout.footer.style.getPropertyPriority("top") !== "important" ||
        Math.abs((parseFloat(layout.footer.style.top) || 0) - px) > 0.01
      ) {
        lastFooterEl = layout.footer;
        lastFooterTop = px;
        setImportantTop(layout.footer, px);
      }
    }
    if (headerUpdates) {
      for (const [headerEl, offset] of headerUpdates) {
        setImportantTop(headerEl, offset);
      }
    }
  };

  const applyProgrammaticScroll = (
    target: number,
    immediateNotify: boolean,
  ) => {
    const layout = readLayout();
    const maxScroll = Math.max(0, layout.totalHeight - viewportHeight());
    const clamped = Math.max(
      0,
      Math.min(Number.isFinite(target) ? target : 0, maxScroll),
    );
    const changed = Math.abs(clamped - virtualScrollTop) > 0.01;
    virtualScrollTop = clamped;
    syncVisualPosition();
    if (!changed) return;
    if (immediateNotify) {
      lastDispatchedTop = clamped;
      root.dispatchEvent(new Event("scroll"));
      return;
    }
    // Deliver programmatic scroll notifications asynchronously via microtask
    // so CodeView never re-enters render() synchronously, without waiting a
    // full frame for the native scrollbar rail event.
    if (!notifyQueued) {
      notifyQueued = true;
      queueMicrotask(() => {
        notifyQueued = false;
        if (Math.abs(lastDispatchedTop - virtualScrollTop) > 0.01) {
          lastDispatchedTop = virtualScrollTop;
          root.dispatchEvent(new Event("scroll"));
        }
      });
    }
  };

  Object.defineProperty(root, "scrollTop", {
    configurable: true,
    get: () => virtualScrollTop,
    set: (value: number) => applyProgrammaticScroll(Number(value), false),
  });

  Object.defineProperty(root, "scrollHeight", {
    configurable: true,
    get: () => Math.max(viewportHeight(), syncSpacerHeight()),
  });

  const proxiedScrollTo: typeof root.scrollTo = ((
    first?: ScrollToOptions | number,
    second?: number,
  ) => {
    const top =
      typeof first === "number"
        ? (second ?? virtualScrollTop)
        : (first?.top ?? virtualScrollTop);
    applyProgrammaticScroll(top, false);
  }) as typeof root.scrollTo;

  Object.defineProperty(root, "scrollTo", {
    configurable: true,
    writable: true,
    value: proxiedScrollTo,
  });

  const onScrollbarScroll = () => {
    const barTop = scrollbar.scrollTop;
    if (Math.abs(barTop - lastBarTop) <= 0.5) {
      return;
    }
    lastBarTop = barTop;
    if (Math.abs(barTop - virtualScrollTop) <= 0.5) {
      if (Math.abs(barTop - lastDispatchedTop) > 0.5) {
        lastDispatchedTop = barTop;
        root.dispatchEvent(new Event("scroll"));
      }
      return;
    }
    virtualScrollTop = barTop;
    lastDispatchedTop = barTop;
    syncVisualPosition();
    root.dispatchEvent(new Event("scroll"));
  };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.deltaY === 0) return;
    let deltaY = event.deltaY;
    if (event.deltaMode === 1) deltaY *= 22;
    else if (event.deltaMode === 2) deltaY *= viewportHeight();
    event.preventDefault();
    applyProgrammaticScroll(virtualScrollTop + deltaY, true);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      isEditableElement(event.target)
    )
      return;
    const page = Math.max(40, Math.round(viewportHeight() * 0.85));
    let target: number | undefined;
    switch (event.key) {
      case "PageDown":
        target = virtualScrollTop + page;
        break;
      case "PageUp":
        target = virtualScrollTop - page;
        break;
      case "ArrowDown":
        if (isInteractiveControl(event.target)) return;
        target = virtualScrollTop + 40;
        break;
      case "ArrowUp":
        if (isInteractiveControl(event.target)) return;
        target = virtualScrollTop - 40;
        break;
      case "Home":
        if (isInteractiveControl(event.target)) return;
        target = 0;
        break;
      case "End":
        if (isInteractiveControl(event.target)) return;
        target = getMaxScroll();
        break;
      case " ":
        if (isInteractiveControl(event.target)) return;
        target = virtualScrollTop + (event.shiftKey ? -page : page);
        break;
      default:
        return;
    }
    event.preventDefault();
    applyProgrammaticScroll(target, true);
  };

  scrollbar.addEventListener("scroll", onScrollbarScroll, { passive: true });
  root.addEventListener("wheel", onWheel, { passive: false });
  root.addEventListener("keydown", onKeyDown);

  const resizeObserver = new ResizeObserver((entries) => {
    let changed = false;
    for (const entry of entries) {
      if (entry.target === root) {
        const next = root.clientHeight;
        if (next !== cachedClientHeight) {
          cachedClientHeight = next;
          changed = true;
        }
      } else if (entry.target === observedFooter) {
        const next = observedFooter.offsetHeight;
        if (next !== cachedFooterHeight) {
          cachedFooterHeight = next;
          changed = true;
        }
      }
    }
    if (changed) syncVisualPosition();
  });
  resizeObserver.observe(root);

  let observedContainer: HTMLElement | null = null;
  let observedStickyOffset: HTMLElement | null = null;
  let observedStickyContainer: HTMLElement | null = null;

  const attachInnerObservers = () => {
    const container = findContainer();
    if (container && container !== observedContainer) {
      observedContainer = container;
      mutationObserver.observe(container, {
        attributes: true,
        attributeFilter: ["style"],
        childList: true,
      });
    }
    const stickyOffset =
      container?.children[0] instanceof HTMLElement
        ? container.children[0]
        : null;
    if (stickyOffset && stickyOffset !== observedStickyOffset) {
      observedStickyOffset = stickyOffset;
      mutationObserver.observe(stickyOffset, {
        attributes: true,
        attributeFilter: ["style"],
      });
    }
    const stickyContainer =
      container?.children[1] instanceof HTMLElement
        ? container.children[1]
        : null;
    if (stickyContainer && stickyContainer !== observedStickyContainer) {
      observedStickyContainer = stickyContainer;
      mutationObserver.observe(stickyContainer, { childList: true });
    }
    const footer = findFooter();
    if (footer !== observedFooter) {
      if (observedFooter) resizeObserver.unobserve(observedFooter);
      observedFooter = footer;
      if (footer) {
        cachedFooterHeight = footer.offsetHeight;
        resizeObserver.observe(footer);
      } else {
        cachedFooterHeight = 0;
      }
    }
  };

  const mutationObserver = new MutationObserver(() => {
    attachInnerObservers();
    syncVisualPosition();
  });

  mutationObserver.observe(root, { childList: true });
  attachInnerObservers();
  syncVisualPosition();

  return () => {
    mutationObserver.disconnect();
    resizeObserver.disconnect();
    scrollbar.removeEventListener("scroll", onScrollbarScroll);
    root.removeEventListener("wheel", onWheel);
    root.removeEventListener("keydown", onKeyDown);
    delete (root as unknown as Record<string, unknown>).scrollTop;
    delete (root as unknown as Record<string, unknown>).scrollHeight;
    delete (root as unknown as Record<string, unknown>).scrollTo;
  };
}
