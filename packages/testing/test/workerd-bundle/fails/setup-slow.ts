await new Promise((go) => setTimeout(go, 500));
(globalThis as { slow?: boolean }).slow = true;
export {};
