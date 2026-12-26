// The market data services call the app's own API routes. In the browser a path is enough;
// on the server (agent tools, scheduled refresh) they need the full address of this process.

let base = '';

export const setApiBase = (url: string) => {
    base = url;
};

export const apiUrl = (path: string): string => `${base}${path}`;
