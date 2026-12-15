/**
 * Lightweight Zero-Dependency React ARIA Primitives for HyperGit
 * Synced with @superhypersource/tokens ARIA widget contract (WCAG 2.2 SC 4.1.2 & 4.1.3).
 */

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';

export type TabsOrientation = 'horizontal' | 'vertical';

interface TabsContextValue {
  activeValue: string;
  selectValue: (value: string) => void;
  orientation: TabsOrientation;
  getTabId: (value: string) => string;
  getPanelId: (value: string) => string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Tabs> root component.`);
  }
  return ctx;
}

function sanitizeIdSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function getNextTabIndex(
  currentIndex: number,
  total: number,
  key: string,
  orientation: TabsOrientation = 'horizontal'
): number | null {
  if (total <= 0 || currentIndex < 0 || currentIndex >= total) return null;
  const prevKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
  const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';

  if (key === nextKey) return (currentIndex + 1) % total;
  if (key === prevKey) return (currentIndex - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return null;
}

export interface TabsProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  orientation?: TabsOrientation;
  idPrefix?: string;
  className?: string;
  children: ReactNode;
}

export function Tabs({
  value,
  defaultValue = '',
  onValueChange,
  orientation = 'horizontal',
  idPrefix,
  className,
  children,
}: TabsProps) {
  const generatedId = useId();
  const baseId = idPrefix ?? generatedId;
  const [uncontrolledValue, setUncontrolledValue] = useState(defaultValue);
  const isControlled = value !== undefined;
  const activeValue = isControlled ? value : uncontrolledValue;

  const selectValue = useCallback(
    (nextValue: string) => {
      if (!isControlled) {
        setUncontrolledValue(nextValue);
      }
      onValueChange?.(nextValue);
    },
    [isControlled, onValueChange]
  );

  const contextValue = useMemo<TabsContextValue>(
    () => ({
      activeValue,
      selectValue,
      orientation,
      getTabId: (val: string) => `${baseId}-tab-${sanitizeIdSegment(val)}`,
      getPanelId: (val: string) => `${baseId}-panel-${sanitizeIdSegment(val)}`,
    }),
    [activeValue, selectValue, orientation, baseId]
  );

  return (
    <TabsContext.Provider value={contextValue}>
      {className ? <div className={className}>{children}</div> : children}
    </TabsContext.Provider>
  );
}

export interface TabListProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

export const TabList = forwardRef<HTMLDivElement, TabListProps>(
  ({ children, onKeyDown, ...props }, ref) => {
    const { orientation, selectValue } = useTabsContext('TabList');
    const internalRef = useRef<HTMLDivElement | null>(null);

    const assignRef = useCallback(
      (node: HTMLDivElement | null) => {
        internalRef.current = node;
        if (typeof ref === 'function') {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      },
      [ref]
    );

    const handleKeyDown = useCallback(
      (event: KeyboardEvent<HTMLDivElement>) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;

        const container = internalRef.current;
        if (!container) return;

        const tabs = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])')
        );
        if (tabs.length === 0) return;

        const activeElement = typeof document !== 'undefined' ? document.activeElement : null;
        let currentIndex = tabs.indexOf(event.target as HTMLButtonElement);
        if (currentIndex === -1 && activeElement) {
          currentIndex = tabs.indexOf(activeElement as HTMLButtonElement);
        }
        if (currentIndex === -1) return;

        const nextIndex = getNextTabIndex(currentIndex, tabs.length, event.key, orientation);
        if (nextIndex === null) return;

        event.preventDefault();
        const nextTab = tabs[nextIndex];
        nextTab.focus();
        const nextValue = nextTab.dataset.tabValue;
        if (nextValue !== undefined) {
          selectValue(nextValue);
        }
      },
      [onKeyDown, orientation, selectValue]
    );

    return (
      <div
        ref={assignRef}
        role="tablist"
        aria-orientation={orientation === 'vertical' ? 'vertical' : undefined}
        onKeyDown={handleKeyDown}
        {...props}
      >
        {children}
      </div>
    );
  }
);

TabList.displayName = 'TabList';

export interface TabProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'value'> {
  value: string;
  children: ReactNode;
}

export const Tab = forwardRef<HTMLButtonElement, TabProps>(
  ({ value, onClick, disabled, tabIndex, children, ...props }, ref) => {
    const { activeValue, selectValue, getTabId, getPanelId } = useTabsContext('Tab');
    const isSelected = activeValue === value;

    const handleClick = useCallback(
      (event: MouseEvent<HTMLButtonElement>) => {
        onClick?.(event);
        if (!event.defaultPrevented && !disabled) {
          selectValue(value);
        }
      },
      [onClick, disabled, selectValue, value]
    );

    return (
      <button
        ref={ref}
        type="button"
        role="tab"
        id={getTabId(value)}
        data-tab-value={value}
        aria-selected={isSelected}
        aria-controls={getPanelId(value)}
        tabIndex={tabIndex ?? (isSelected ? 0 : -1)}
        disabled={disabled}
        onClick={handleClick}
        {...props}
      >
        {children}
      </button>
    );
  }
);

Tab.displayName = 'Tab';

export interface TabPanelProps extends HTMLAttributes<HTMLDivElement> {
  value: string;
  forceMount?: boolean;
  applyHiddenAttr?: boolean;
  children: ReactNode;
}

export const TabPanel = forwardRef<HTMLDivElement, TabPanelProps>(
  ({ value, forceMount = false, applyHiddenAttr = true, children, ...props }, ref) => {
    const { activeValue, getTabId, getPanelId } = useTabsContext('TabPanel');
    const isSelected = activeValue === value;

    if (!isSelected && !forceMount) {
      return null;
    }

    return (
      <div
        ref={ref}
        role="tabpanel"
        id={getPanelId(value)}
        aria-labelledby={getTabId(value)}
        hidden={applyHiddenAttr && !isSelected ? true : undefined}
        {...props}
      >
        {children}
      </div>
    );
  }
);

TabPanel.displayName = 'TabPanel';

export interface ToggleButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  pressed: boolean;
  onPressedChange?: (pressed: boolean) => void;
}

export const ToggleButton = forwardRef<HTMLButtonElement, ToggleButtonProps>(
  ({ pressed, onPressedChange, onClick, type = 'button', disabled, ...props }, ref) => {
    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented && !disabled) {
        onPressedChange?.(!pressed);
      }
    };

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled}
        aria-pressed={pressed}
        onClick={handleClick}
        {...props}
      />
    );
  }
);

ToggleButton.displayName = 'ToggleButton';

export interface LiveRegionProps extends HTMLAttributes<HTMLDivElement> {
  politeness?: 'polite' | 'assertive' | 'off';
  atomic?: boolean;
  children?: ReactNode;
}

export const LiveRegion = forwardRef<HTMLDivElement, LiveRegionProps>(
  ({ politeness = 'polite', atomic = true, children, ...props }, ref) => (
    <div ref={ref} role="status" aria-live={politeness} aria-atomic={atomic} {...props}>
      {children}
    </div>
  )
);

LiveRegion.displayName = 'LiveRegion';
