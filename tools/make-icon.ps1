param(
    [string]$Out = "$PSScriptRoot\..\assets\app.ico",
    [string]$Preview = "$env:TEMP\animeagg-icon.png"
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$dir = Split-Path -Parent $Out
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }

$size = 256
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

# --- dark rounded background ---
$bg = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 56
$bg.AddArc(0, 0, $r * 2, $r * 2, 180, 90)
$bg.AddArc($size - $r * 2, 0, $r * 2, $r * 2, 270, 90)
$bg.AddArc($size - $r * 2, $size - $r * 2, $r * 2, $r * 2, 0, 90)
$bg.AddArc(0, $size - $r * 2, $r * 2, $r * 2, 90, 90)
$bg.CloseFigure()
$bgBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 27, 35, 45))
$g.FillPath($bgBrush, $bg)

# --- A letter ---
$points = @(
    (New-Object System.Drawing.PointF 128, 28),
    (New-Object System.Drawing.PointF 48, 222),
    (New-Object System.Drawing.PointF 88, 222),
    (New-Object System.Drawing.PointF 128, 118),
    (New-Object System.Drawing.PointF 168, 222),
    (New-Object System.Drawing.PointF 208, 222)
)
$letter = New-Object System.Drawing.Drawing2D.GraphicsPath
$letter.AddPolygon($points)
$letter.FillMode = [System.Drawing.Drawing2D.FillMode]::Winding

$from = New-Object System.Drawing.PointF 48, 0
$to = New-Object System.Drawing.PointF 208, 0
$violet = [System.Drawing.Color]::FromArgb(255, 139, 92, 246)
$cyan = [System.Drawing.Color]::FromArgb(255, 34, 211, 238)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $from, $to, $violet, $cyan
$g.FillPath($brush, $letter)

# --- play triangle ---
$play = @(
    (New-Object System.Drawing.PointF 116, 142),
    (New-Object System.Drawing.PointF 160, 172),
    (New-Object System.Drawing.PointF 116, 202)
)
$playPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$playPath.AddPolygon($play)
$g.FillPath($brush, $playPath)

$g.Dispose()

$bmp.Save($Preview, [System.Drawing.Imaging.ImageFormat]::Png)

# --- collect 32bpp DIB images for each size ---
$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$images = @()

foreach ($s in $sizes) {
    $small = New-Object System.Drawing.Bitmap $s, $s, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg = [System.Drawing.Graphics]::FromImage($small)
    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $sg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $sg.DrawImage($bmp, 0, 0, $s, $s)
    $sg.Dispose()

    $rect = New-Object System.Drawing.Rectangle 0, 0, $s, $s
    $data = $small.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $stride = $data.Stride
    $pixels = New-Object byte[] ($stride * $s)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
    $small.UnlockBits($data)
    $small.Dispose()

    # BMP DIB: header + bottom-up BGRA + AND mask
    $maskStride = [math]::Ceiling($s / 32.0) * 4
    $mask = New-Object byte[] ($maskStride * $s)
    $xorSize = $s * 4
    $total = 40 + $s * $s * 4 + $mask.Length

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter $ms

    $bw.Write([UInt32]40)          # biSize
    $bw.Write([Int32]$s)           # biWidth
    $bw.Write([Int32]($s * 2))     # biHeight (XOR + AND)
    $bw.Write([UInt16]1)           # biPlanes
    $bw.Write([UInt16]32)          # biBitCount
    $bw.Write([UInt32]0)           # biCompression
    $bw.Write([UInt32]($s * $s * 4))
    $bw.Write([Int32]0)
    $bw.Write([Int32]0)
    $bw.Write([UInt32]0)
    $bw.Write([UInt32]0)

    for ($y = $s - 1; $y -ge 0; $y--) {
        $bw.Write($pixels, $y * $stride, $xorSize)
    }

    $bw.Write($mask)

    $bw.Flush()
    $bytes = $ms.ToArray()
    $bw.Close()
    $ms.Dispose()

    $images += , @{ Size = $s; Bytes = $bytes }
}

$bmp.Dispose()

# --- ICO container ---
$fs = [System.IO.File]::Create($Out)
$bw = New-Object System.IO.BinaryWriter $fs

$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$images.Count)

$offset = 6 + 16 * $images.Count
foreach ($img in $images) {
    $dim = if ($img.Size -ge 256) { 0 } else { $img.Size }
    $bw.Write([Byte]$dim)
    $bw.Write([Byte]$dim)
    $bw.Write([Byte]0)
    $bw.Write([Byte]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]32)
    $bw.Write([UInt32]$img.Bytes.Length)
    $bw.Write([UInt32]$offset)
    $offset += $img.Bytes.Length
}

foreach ($img in $images) {
    $bw.Write($img.Bytes)
}

$bw.Flush()
$bw.Close()
$fs.Close()

Write-Host "Icon written: $Out ($([math]::Round((Get-Item $Out).Length / 1KB, 1)) KB)"
Write-Host "Preview: $Preview"
