import zxing from '@zxing/library';

const { BinaryBitmap, DecodeHintType, HybridBinarizer, QRCodeReader, RGBLuminanceSource } = zxing;

export function decodeGeneratedQr(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  withCaption = false,
): string {
  return new QRCodeReader()
    .decode(
      new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(pixels, width, height))),
      new Map([[withCaption ? DecodeHintType.TRY_HARDER : DecodeHintType.PURE_BARCODE, true]]),
    )
    .getText();
}
