// Razorpay Checkout (TEST mode) loader.
//
// The checkout script is loaded lazily from Razorpay's CDN on first use and the
// instance is cached for the session. Only the PUBLIC key id (returned by the
// backend order endpoint) ever reaches the browser — the key secret and webhook
// secret stay server-side.

export type RazorpayCheckoutResponse = {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
};

type RazorpayInstance = { open: () => void };
type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

let loading: Promise<RazorpayConstructor> | null = null;

export function loadRazorpayCheckout(): Promise<RazorpayConstructor> {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  if (!loading) {
    loading = new Promise<RazorpayConstructor>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error('Razorpay failed to initialise')));
      script.onerror = () => {
        loading = null;
        reject(new Error('Unable to load the Razorpay checkout script. Check your connection and try again.'));
      };
      document.head.appendChild(script);
    });
  }
  return loading;
}
