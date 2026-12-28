if (!(globalThis as { slow?: boolean }).slow) throw new Error("it runs before the setup file in front of it has ended");
export {};
