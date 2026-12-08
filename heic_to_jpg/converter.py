from dataclasses import dataclass
from pathlib import Path

import pillow_heif
from PIL import Image, ImageOps


JPEG_QUALITY = 100

pillow_heif.register_heif_opener()


@dataclass(frozen=True)
class ConversionResult:
    output_path: Path
    input_size: int
    output_size: int
    width: int
    height: int


def _reserve_output_path(source: Path, output_dir: Path) -> Path:
    """Reserve a unique name atomically so an existing JPG is never replaced."""
    candidate = output_dir / (source.stem + ".jpg")
    suffix = 1
    while True:
        try:
            with candidate.open("xb"):
                return candidate
        except FileExistsError:
            candidate = output_dir / f"{source.stem} ({suffix}).jpg"
            suffix += 1


def _jpeg_ready_image(image: Image.Image) -> Image.Image:
    if "A" in image.getbands() or "transparency" in image.info:
        rgba = image.convert("RGBA")
        background = Image.new("RGB", rgba.size, "white")
        background.paste(rgba, mask=rgba.getchannel("A"))
        background.info.update(image.info)
        return background
    if image.mode in ("RGB", "L", "CMYK"):
        return image
    converted = image.convert("RGB")
    converted.info.update(image.info)
    return converted


def convert_heic_to_jpg(source_path: str | Path, output_dir: str | Path) -> ConversionResult:
    source = Path(source_path)
    destination_dir = Path(output_dir)
    destination_dir.mkdir(parents=True, exist_ok=True)

    reserved_path: Path | None = None
    try:
        with Image.open(source) as opened_image:
            opened_image.load()
            oriented_image = ImageOps.exif_transpose(opened_image)
            image = _jpeg_ready_image(oriented_image)
            exif_data = image.getexif().tobytes()
            icc_profile = image.info.get("icc_profile")
            width, height = image.size
            reserved_path = _reserve_output_path(source, destination_dir)

            save_options: dict[str, object] = {
                "format": "JPEG",
                "quality": JPEG_QUALITY,
                "subsampling": 0,
                "optimize": True,
                "progressive": True,
            }
            if exif_data:
                save_options["exif"] = exif_data
            if icc_profile:
                save_options["icc_profile"] = icc_profile
            image.save(reserved_path, **save_options)

        return ConversionResult(
            output_path=reserved_path,
            input_size=source.stat().st_size,
            output_size=reserved_path.stat().st_size,
            width=width,
            height=height,
        )
    except Exception:
        if reserved_path is not None:
            reserved_path.unlink(missing_ok=True)
        raise


def format_size(size_bytes: int) -> str:
    if size_bytes < 1024:
        return f"{size_bytes} B"
    if size_bytes < 1024 * 1024:
        return f"{size_bytes / 1024:.1f} KB"
    return f"{size_bytes / (1024 * 1024):.2f} MB"


def format_size_change(input_size: int, output_size: int) -> str:
    if input_size == 0:
        return "—"
    change = ((output_size - input_size) / input_size) * 100
    return f"{change:+.1f}%"


def describe_error(error: Exception) -> str:
    message = str(error).strip()
    if message:
        return f"{type(error).__name__}: {message}"
    return f"{type(error).__name__}: file tidak dapat dibaca atau dikonversi"
