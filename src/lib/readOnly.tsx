import { createContext, useContext, type ReactNode } from 'react';

const ReadOnlyContext = createContext<boolean>(false);

export function ReadOnlyProvider({
  value,
  children,
}: {
  value: boolean;
  children: ReactNode;
}) {
  return <ReadOnlyContext.Provider value={value}>{children}</ReadOnlyContext.Provider>;
}

/**
 * Returns true when the current user is in Read-Only inspection mode
 * (e.g. App Owner / Platform Admin viewing the operational user app).
 */
export function useReadOnly(): boolean {
  return useContext(ReadOnlyContext);
}
