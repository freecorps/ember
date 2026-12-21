/** A library-style client: its method is declared to return a Promise (no body to analyze). */
export interface Mailer {
  send(to: string): Promise<void>;
}
export declare const mailer: Mailer;
