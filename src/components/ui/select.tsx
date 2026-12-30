import {
  Children,
  Fragment,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FocusEventHandler,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { pushBackButtonModalHandler } from "./dialog";

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {}

interface ParsedOption {
  value: string;
  label: string;
  disabled: boolean;
  hidden: boolean;
  group?: string;
}

function flattenOptionText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenOptionText).join("");
  if (isValidElement(node)) {
    return flattenOptionText((node.props as { children?: ReactNode })?.children);
  }
  return "";
}

function extractSelectOptions(children: ReactNode, groupLabel?: string): ParsedOption[] {
  const result: ParsedOption[] = [];

  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;

    const el = child as ReactElement<{
      value?: string | number | readonly string[];
      label?: string;
      disabled?: boolean;
      hidden?: boolean;
      children?: ReactNode;
    }>;

    if (el.type === Fragment) {
      result.push(...extractSelectOptions(el.props.children, groupLabel));
      return;
    }

    if (el.type === "optgroup") {
      const nextGroup = el.props.label ? String(el.props.label) : groupLabel;
      const groupDisabled = Boolean(el.props.disabled);
      const groupOptions = extractSelectOptions(el.props.children, nextGroup);
      if (groupDisabled) {
        groupOptions.forEach((opt) => {
          opt.disabled = true;
        });
      }
      result.push(...groupOptions);
      return;
    }

    if (el.type === "option") {
      const text = flattenOptionText(el.props.children).trim();
      const label = el.props.label ? String(el.props.label) : text;
      const rawVal = el.props.value;
      const val =
        rawVal !== undefined && rawVal !== null
          ? Array.isArray(rawVal)
            ? String(rawVal[0] ?? "")
            : String(rawVal)
          : text;
      result.push({
        value: val,
        label: label || val,
        disabled: Boolean(el.props.disabled),
        hidden: Boolean(el.props.hidden),
        group: groupLabel,
      });
    }
  });

  return result;
}

/**
 * Unified, accessible, opaque portal listbox Select component.
 * Preserves the exact native `<select>` prop contract (`id`, `name`, `value`, `defaultValue`,
 * `onChange`, `disabled`, `required`, `aria-*`, `title`, `className`, `ref`, `<option>`/`<optgroup>` children)
 * while eliminating Android WebView OEM `SelectPopupDialog` theme/background leaks across all devices.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(
  (
    {
      className,
      children,
      value,
      defaultValue,
      onChange,
      disabled,
      multiple,
      size,
      id,
      name,
      required,
      title,
      style,
      onClick,
      onBlur,
      onFocus,
      onKeyDown,
      "aria-label": ariaLabel,
      "aria-labelledby": ariaLabelledBy,
      "aria-describedby": ariaDescribedBy,
      ...restProps
    },
    ref,
  ) => {
    const options = useMemo(() => extractSelectOptions(children), [children]);
    const visibleOptions = useMemo(() => options.filter((o) => !o.hidden), [options]);

    const isControlled = value !== undefined;
    const [uncontrolledValue, setUncontrolledValue] = useState<string>(() => {
      if (defaultValue !== undefined && defaultValue !== null) {
        return Array.isArray(defaultValue) ? String(defaultValue[0] ?? "") : String(defaultValue);
      }
      return visibleOptions[0]?.value ?? options[0]?.value ?? "";
    });

    const currentValue = isControlled
      ? Array.isArray(value)
        ? String(value[0] ?? "")
        : String(value ?? "")
      : uncontrolledValue;

    const selectedOption = useMemo(() => {
      const exact = options.find((o) => o.value === currentValue);
      if (exact) return exact;
      return visibleOptions[0] ?? options[0] ?? null;
    }, [options, visibleOptions, currentValue]);

    const [isOpen, setIsOpen] = useState(false);
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const [menuPos, setMenuPos] = useState<{
      top?: number;
      bottom?: number;
      left: number;
      width: number;
      maxHeight: number;
    }>({ top: 0, left: 8, width: 200, maxHeight: 260 });

    const triggerRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const hiddenSelectRef = useRef<HTMLSelectElement | null>(null);
    const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({ buffer: "", timer: null });

    const setSelectRefs = useCallback(
      (node: HTMLSelectElement | null) => {
        hiddenSelectRef.current = node;
        if (typeof ref === "function") {
          ref(node);
        } else if (ref && typeof ref === "object") {
          (ref as { current: HTMLSelectElement | null }).current = node;
        }
      },
      [ref],
    );

    const updatePosition = useCallback(() => {
      const trigger = triggerRef.current;
      if (!trigger || typeof window === "undefined") return;
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth || 360;
      const vv = window.visualViewport;
      const vh = vv ? vv.height : window.innerHeight || 640;
      const vpTop = vv ? vv.offsetTop : 0;

      const margin = 8;
      const spaceBelow = Math.max(0, vpTop + vh - rect.bottom - margin);
      const spaceAbove = Math.max(0, rect.top - vpTop - margin);
      const preferredMax = 280;
      const showAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
      const availableHeight = showAbove ? spaceAbove : spaceBelow;
      const maxHeight = Math.max(120, Math.min(preferredMax, Math.floor(availableHeight - 6)));

      const desiredWidth = Math.max(rect.width, 160);
      const width = Math.min(desiredWidth, Math.max(140, vw - margin * 2));
      let left = rect.left;
      if (left + width > vw - margin) {
        left = Math.max(margin, vw - width - margin);
      }
      if (left < margin) left = margin;

      setMenuPos({
        top: showAbove ? undefined : Math.round(rect.bottom + 4),
        bottom: showAbove ? Math.round((window.innerHeight || vh) - rect.top + 4) : undefined,
        left: Math.round(left),
        width: Math.round(width),
        maxHeight,
      });
    }, []);

    const closeMenu = useCallback((restoreFocus = false) => {
      setIsOpen(false);
      if (restoreFocus) {
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    }, []);

    const commitSelection = useCallback(
      (nextValue: string) => {
        if (!isControlled) {
          setUncontrolledValue(nextValue);
        }
        if (hiddenSelectRef.current) {
          hiddenSelectRef.current.value = nextValue;
        }
        setIsOpen(false);

        if (onChange && nextValue !== currentValue) {
          const targetObj = hiddenSelectRef.current ?? ({
            value: nextValue,
            name: name ?? "",
            id: id ?? "",
            type: "select-one",
          } as unknown as HTMLSelectElement);
          if (hiddenSelectRef.current) {
            hiddenSelectRef.current.value = nextValue;
          }
          const syntheticEvent = {
            target: targetObj,
            currentTarget: targetObj,
            type: "change",
            bubbles: true,
            cancelable: false,
            preventDefault: () => {},
            stopPropagation: () => {},
          } as unknown as ChangeEvent<HTMLSelectElement>;
          onChange(syntheticEvent);
        }

        requestAnimationFrame(() => triggerRef.current?.focus());
      },
      [isControlled, onChange, currentValue, name, id],
    );

    useEffect(() => {
      if (!isOpen) return;

      const selectedIdx = visibleOptions.findIndex((o) => o.value === currentValue && !o.disabled);
      const firstEnabledIdx = visibleOptions.findIndex((o) => !o.disabled);
      setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : Math.max(0, firstEnabledIdx));
      updatePosition();

      const unregisterBack = pushBackButtonModalHandler(() => setIsOpen(false));

      const handleOutsidePointer = (event: MouseEvent | TouchEvent) => {
        const target = event.target as Node | null;
        if (!target) return;
        if (triggerRef.current?.contains(target)) return;
        if (menuRef.current?.contains(target)) return;
        setIsOpen(false);
      };

      const handleScroll = (event: Event) => {
        const target = event.target;
        if (target instanceof Node && menuRef.current?.contains(target)) {
          return;
        }
        updatePosition();
      };

      const handleEscapeCapture = (event: globalThis.KeyboardEvent) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          closeMenu(true);
        }
      };

      document.addEventListener("mousedown", handleOutsidePointer, true);
      document.addEventListener("touchstart", handleOutsidePointer, true);
      window.addEventListener("keydown", handleEscapeCapture, true);
      window.addEventListener("scroll", handleScroll, true);
      window.addEventListener("resize", updatePosition);
      window.visualViewport?.addEventListener("resize", updatePosition);

      return () => {
        unregisterBack();
        document.removeEventListener("mousedown", handleOutsidePointer, true);
        document.removeEventListener("touchstart", handleOutsidePointer, true);
        window.removeEventListener("keydown", handleEscapeCapture, true);
        window.removeEventListener("scroll", handleScroll, true);
        window.removeEventListener("resize", updatePosition);
        window.visualViewport?.removeEventListener("resize", updatePosition);
      };
    }, [isOpen, currentValue, visibleOptions, updatePosition, closeMenu]);

    // Scroll highlighted option into view cleanly when keyboard navigating
    useEffect(() => {
      if (!isOpen || !menuRef.current) return;
      const el = menuRef.current.querySelector<HTMLElement>(`[data-select-idx="${highlightedIndex}"]`);
      el?.scrollIntoView({ block: "nearest" });
    }, [isOpen, highlightedIndex]);

    useEffect(() => {
      if (disabled && isOpen) {
        setIsOpen(false);
      }
    }, [disabled, isOpen]);

    // Fallback to styled native `<select>` only for multi-select or inline `size > 1` listboxes
    if (multiple || (typeof size === "number" && size > 1)) {
      return (
        <select
          ref={setSelectRefs}
          id={id}
          name={name}
          value={value}
          defaultValue={defaultValue}
          onChange={onChange}
          disabled={disabled}
          multiple={multiple}
          size={size}
          required={required}
          title={title}
          style={style}
          onClick={onClick}
          onBlur={onBlur}
          onFocus={onFocus}
          onKeyDown={onKeyDown}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          className={cn(
            "flex h-10 w-full rounded-md border border-input bg-background text-foreground px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
          {...restProps}
        >
          {children}
        </select>
      );
    }

    const moveHighlight = (direction: 1 | -1) => {
      if (visibleOptions.length === 0) return;
      let next = highlightedIndex;
      for (let i = 0; i < visibleOptions.length; i++) {
        next = (next + direction + visibleOptions.length) % visibleOptions.length;
        if (!visibleOptions[next]?.disabled) {
          setHighlightedIndex(next);
          return;
        }
      }
    };

    const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
      if (onKeyDown) {
        onKeyDown(e as unknown as KeyboardEvent<HTMLSelectElement>);
        if (e.defaultPrevented) return;
      }
      if (disabled) return;

      if (!isOpen) {
        if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          setIsOpen(true);
        }
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      } else if (e.key === "Tab") {
        setIsOpen(false);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        moveHighlight(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveHighlight(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        const firstIdx = visibleOptions.findIndex((o) => !o.disabled);
        if (firstIdx >= 0) setHighlightedIndex(firstIdx);
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = visibleOptions.length - 1; i >= 0; i--) {
          if (!visibleOptions[i].disabled) {
            setHighlightedIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const picked = visibleOptions[highlightedIndex];
        if (picked && !picked.disabled) {
          commitSelection(picked.value);
        }
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const nextBuf = (typeaheadRef.current.buffer + e.key).toLowerCase();
        typeaheadRef.current.buffer = nextBuf;
        if (typeaheadRef.current.timer !== null) {
          window.clearTimeout(typeaheadRef.current.timer);
        }
        typeaheadRef.current.timer = window.setTimeout(() => {
          typeaheadRef.current.buffer = "";
          typeaheadRef.current.timer = null;
        }, 500);
        const matchIdx = visibleOptions.findIndex(
          (o) => !o.disabled && o.label.toLowerCase().startsWith(nextBuf),
        );
        if (matchIdx >= 0) {
          setHighlightedIndex(matchIdx);
        }
      }
    };

    const needsHiddenSelect = Boolean(name || required || ref);

    let lastRenderedGroup: string | undefined;

    return (
      <>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          role="combobox"
          aria-expanded={isOpen}
          aria-haspopup="listbox"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          disabled={disabled}
          title={title}
          style={style}
          onClick={(e: ReactMouseEvent<HTMLButtonElement>) => {
            if (onClick) {
              onClick(e as unknown as ReactMouseEvent<HTMLSelectElement>);
              if (e.defaultPrevented) return;
            }
            if (!disabled) {
              setIsOpen((prev) => !prev);
            }
          }}
          onKeyDown={handleTriggerKeyDown}
          onFocus={onFocus as unknown as FocusEventHandler<HTMLButtonElement>}
          onBlur={onBlur as unknown as FocusEventHandler<HTMLButtonElement>}
          className={cn(
            "flex h-10 w-full items-center justify-between gap-1.5 rounded-md border border-input bg-background text-foreground px-3 py-2 text-sm text-left ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer select-none transition-colors",
            className,
          )}
        >
          <span className="min-w-0 flex-1 truncate">{selectedOption?.label ?? ""}</span>
          <ChevronDown
            className={cn(
              "h-3.5 w-3.5 shrink-0 opacity-65 transition-transform duration-150",
              isOpen && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>

        {needsHiddenSelect && (
          <select
            ref={setSelectRefs}
            name={name}
            value={currentValue}
            required={required}
            disabled={disabled}
            tabIndex={-1}
            aria-hidden="true"
            onChange={() => {}}
            className="sr-only pointer-events-none"
            style={{ position: "fixed", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
          >
            {children}
          </select>
        )}

        {isOpen &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              ref={menuRef}
              role="listbox"
              aria-label={ariaLabel || title || "Options"}
              style={{
                position: "fixed",
                top: menuPos.top !== undefined ? `${menuPos.top}px` : undefined,
                bottom: menuPos.bottom !== undefined ? `${menuPos.bottom}px` : undefined,
                left: `${menuPos.left}px`,
                width: `${menuPos.width}px`,
                maxWidth: "calc(100vw - 16px)",
                maxHeight: `${menuPos.maxHeight}px`,
                zIndex: 9999,
                isolation: "isolate",
                backgroundColor: "hsl(var(--popover))",
                color: "hsl(var(--popover-foreground))",
              }}
              className="overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover text-popover-foreground p-1 shadow-2xl animate-in fade-in-0 zoom-in-95"
            >
              {visibleOptions.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-muted-foreground">No options</div>
              ) : (
                visibleOptions.map((opt, idx) => {
                  const isSelected = opt.value === currentValue;
                  const isHighlighted = idx === highlightedIndex;
                  const showGroupHeader = Boolean(opt.group && opt.group !== lastRenderedGroup);
                  lastRenderedGroup = opt.group;

                  return (
                    <Fragment key={`${opt.group ?? ""}:${opt.value}:${idx}`}>
                      {showGroupHeader && (
                        <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                          {opt.group}
                        </div>
                      )}
                      <div
                        role="option"
                        data-select-idx={idx}
                        aria-selected={isSelected}
                        aria-disabled={opt.disabled || undefined}
                        onMouseEnter={() => {
                          if (!opt.disabled) setHighlightedIndex(idx);
                        }}
                        onMouseDown={(e) => {
                          // Prevent trigger blur before selection completes on touch/mouse
                          e.preventDefault();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!opt.disabled) {
                            commitSelection(opt.value);
                          }
                        }}
                        className={cn(
                          "flex items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs sm:text-sm leading-snug transition-colors",
                          opt.disabled
                            ? "opacity-45 cursor-not-allowed text-muted-foreground"
                            : isSelected
                              ? "bg-primary text-primary-foreground font-medium cursor-pointer"
                              : isHighlighted
                                ? "bg-accent text-accent-foreground cursor-pointer"
                                : "text-popover-foreground hover:bg-accent/70 cursor-pointer",
                        )}
                      >
                        <span className="min-w-0 flex-1 break-words">{opt.label}</span>
                        {isSelected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                      </div>
                    </Fragment>
                  );
                })
              )}
            </div>,
            document.body,
          )}
      </>
    );
  },
);
Select.displayName = "Select";
