/** No ctx parameter, so not a candidate: an async function doing I/O, the shared root. */
export async function geocode(address: string): Promise<{ lat: number; lng: number }> {
  const res = await fetch(`https://geo.example.com/?q=${encodeURIComponent(address)}`);
  return (await res.json()) as { lat: number; lng: number };
}
