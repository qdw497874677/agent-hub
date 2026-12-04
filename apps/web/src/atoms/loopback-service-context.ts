import { createContext, useContext } from 'react';

export type LoopbackResult = { message: string; retry: boolean } | null;
export const LoopbackServiceContext = createContext<{ resolve: (port: number) => Promise<LoopbackResult>; cancel: () => void } | null>(null);
export const useLoopbackService = () => useContext(LoopbackServiceContext);
