type JsQrInversionAttempts = "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst";

interface JsQrOptions {
    inversionAttempts?: JsQrInversionAttempts;
}

interface JsQrResult {
    data: string;
    binaryData: number[][];
    location: unknown;
}

declare function jsQR(data: Uint8ClampedArray, width: number, height: number, options?: JsQrOptions): JsQrResult | null;

export default jsQR;