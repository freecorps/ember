// Used by the backend and by the clients.
export const MAX_LENGTH = 20;
export const short = (text: string) => (text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text);
