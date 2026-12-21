import {
  createContext,
  useContext,
  useId,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode
} from 'react';

interface TabsContextValue {
  idPrefix: string;
  value: string | null;
  defaultTabbableValue?: string;
  onValueChange: (nextValue: string) => void;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a <Tabs> component.`);
  }
  return ctx;
}

export interface TabsProps<T extends string = string> {
  value: T | null;
  defaultTabbableValue?: T;
  onValueChange: (value: T) => void;
  idPrefix?: string;
  children: ReactNode;
}

export function Tabs<T extends string = string>({
  value,
  defaultTabbableValue,
  onValueChange,
  idPrefix,
  children
}: TabsProps<T>) {
  const generatedId = useId();
  const prefix = idPrefix ?? generatedId;

  return (
    <TabsContext.Provider
      value={{
        idPrefix: prefix,
        value,
        defaultTabbableValue,
        onValueChange: (next) => onValueChange(next as T)
      }}
    >
      {children}
    </TabsContext.Provider>
  );
}

export interface TabListProps {
  ariaLabel: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

export function TabList({ ariaLabel, className, style, children }: TabListProps) {
  const { onValueChange } = useTabsContext('TabList');

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      e.key !== 'ArrowRight' &&
      e.key !== 'ArrowLeft' &&
      e.key !== 'Home' &&
      e.key !== 'End'
    ) {
      return;
    }

    const tabs = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])')
    );
    if (tabs.length === 0) return;

    const currentIndex = tabs.indexOf(document.activeElement as HTMLElement);
    if (currentIndex === -1) return;

    e.preventDefault();
    let nextIndex = currentIndex;
    if (e.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = tabs.length - 1;
    }

    const nextTab = tabs[nextIndex];
    nextTab.focus();
    const nextValue = nextTab.dataset.tabValue;
    if (nextValue) {
      onValueChange(nextValue);
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={className}
      style={style}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
  );
}

export interface TabProps {
  value: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

export function Tab({ value, className, style, children }: TabProps) {
  const { idPrefix, value: activeValue, defaultTabbableValue, onValueChange } =
    useTabsContext('Tab');

  const isSelected = activeValue === value;
  const isTabbable = isSelected || (activeValue === null && defaultTabbableValue === value);
  const tabId = `${idPrefix}-tab-${value}`;
  const panelId = `${idPrefix}-panel-${value}`;

  return (
    <button
      id={tabId}
      type="button"
      role="tab"
      aria-selected={isSelected}
      aria-controls={panelId}
      tabIndex={isTabbable ? 0 : -1}
      data-tab-value={value}
      className={className}
      style={style}
      onClick={() => onValueChange(value)}
    >
      {children}
    </button>
  );
}

export interface TabPanelProps {
  value: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

export function TabPanel({ value, className, style, children }: TabPanelProps) {
  const { idPrefix, value: activeValue } = useTabsContext('TabPanel');
  const isActive = activeValue === value;
  const tabId = `${idPrefix}-tab-${value}`;
  const panelId = `${idPrefix}-panel-${value}`;

  if (!isActive) {
    return <div role="tabpanel" id={panelId} aria-labelledby={tabId} hidden />;
  }

  return (
    <div role="tabpanel" id={panelId} aria-labelledby={tabId} className={className} style={style}>
      {children}
    </div>
  );
}
