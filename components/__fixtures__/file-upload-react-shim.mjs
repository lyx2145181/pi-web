// Render each component's JSX as data; the existing hook harness drives its lifecycle.
export * from "../../hooks/__fixtures__/react-hook-shim.mjs";
export { Children, createElement, Fragment } from "react";

export const createContext = (value) => ({ value });
export const useContext = (context) => context.value;
export const forwardRef = (render) => render;
export const memo = (render) => render;
export const useImperativeHandle = () => {};
export const useSyncExternalStore = (_subscribe, _getSnapshot, getServerSnapshot) => getServerSnapshot();

const i18n = { t: (key) => key };
export const useI18n = () => i18n;
