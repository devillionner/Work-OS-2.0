# Повертає розпізнавання тексту ru-RU, яким Viber Desktop читає назви чатів, і не дає Windows прибрати його знову.
# Windows сама видаляє мовні компоненти мов, яких немає у списку мов користувача (задача ReconcileLanguageResources;
# так ru-RU зник 2026-11-28), тому спершу російська додається в список мов з українською розкладкою (нова розкладка
# не з'являється), а потім компонент OCR ставиться від адміністратора (одне вікно дозволу Windows).
# Запуск: меню runner «Повернути розпізнавання тексту для Viber» або вручну; нічого не надсилає й Viber не чіпає.
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
$Capability = 'Language.OCR~~~ru-RU~0.0.1.0'

function Test-OcrRussian {
    try {
        [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
        return [bool](@([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) | Where-Object { $_ -like 'ru*' } | Select-Object -First 1)
    } catch { return (Test-Path -LiteralPath (Join-Path $env:windir 'OCR\ru-ru')) }
}

$result = @{ ok = $false; language = 'kept'; capability = 'present' }
try {
    $list = Get-WinUserLanguageList
    if (-not ($list | Where-Object { $_.LanguageTag -like 'ru*' })) {
        $ru = (New-WinUserLanguageList 'ru')[0]
        $ru.InputMethodTips.Clear()
        $ru.InputMethodTips.Add('0419:00000422')
        $list.Add($ru)
        Set-WinUserLanguageList $list -Force
        $result.language = 'added'
    }
} catch { $result.language = 'failed: ' + $_.Exception.Message }

if (-not (Test-OcrRussian)) {
    $result.capability = 'installing'
    try {
        Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', "Add-WindowsCapability -Online -Name '$Capability' | Out-Null")
    } catch { $result.capability = 'denied' }
}
$result.ok = Test-OcrRussian
if ($result.ok -and $result.capability -eq 'installing') { $result.capability = 'installed' }

if ($Quiet) { $result | ConvertTo-Json -Compress; return }
Add-Type -AssemblyName System.Windows.Forms
if ($result.ok) {
    [void][System.Windows.Forms.MessageBox]::Show('Розпізнавання тексту ru-RU є. Viber продовжить сам після наступної перевірки (до 10 хв) або натисни «Перевірити й продовжити» в Work OS.', 'Work OS runner')
} else {
    [void][System.Windows.Forms.MessageBox]::Show('Не вдалося поставити розпізнавання тексту ru-RU (' + $result.capability + '). Спробуй ще раз і дозволь зміни у вікні Windows.', 'Work OS runner')
}
