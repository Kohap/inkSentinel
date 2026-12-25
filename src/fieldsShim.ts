// In the Muse Space, actionFields is a build macro that copies
// input limits (maxLength/min/max) from the server action schemas
// onto form inputs. The domain build has no macro step, so inputs
// get no extra attributes here; every limit is still enforced
// server-side by the Pages Function handlers, and the forms keep
// their own client-side validation messages.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deepEmpty: any = new Proxy(
  {},
  { get: () => deepEmpty },
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function actionFields<T>(): any {
  return deepEmpty;
}
