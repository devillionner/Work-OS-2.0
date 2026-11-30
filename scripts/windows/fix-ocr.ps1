# Повертає розпізнавання тексту ru-RU, яким Viber Desktop читає назви чатів, і не дає Windows прибрати його знову.
# Windows сама видаляє мовні компоненти мов, яких немає у списку мов користувача (задача ReconcileLanguageResources;
# так ru-RU зник 2026-11-28), тому спершу російська додається в список мов з українською розкладкою (нова розкладка
# не з'являється), а потім компонент OCR ставиться від адміністратора (одне вікно дозволу Windows).
# Після додавання мови Windows здебільшого сама доставляє її компоненти (задача LanguageComponentsInstaller\Installation,
# без прав адміністратора), тож спершу чекаємо на це й лише потім просимо дозволу адміністратора.
# Запуск: трей (сам, з -NoElevate, коли OCR зник), меню runner «Повернути розпізнавання тексту для Viber», інсталятор.
# Нічого не надсилає й Viber не чіпає.
param([switch]$Quiet, [switch]$NoElevate, [int]$WaitSeconds = 180)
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
        # Українська розкладка, як у самого користувача (розширена 00020422, якщо вона є), щоб друк не змінювався.
        $ukTip = @($list | Where-Object { $_.LanguageTag -like 'uk*' } | ForEach-Object { $_.InputMethodTips } | Where-Object { $_ -like '0422:*' } | Select-Object -First 1)
        $layout = if ($ukTip) { ($ukTip[0] -split ':')[1] } else { '00000422' }
        $ru.InputMethodTips.Add('0419:' + $layout)
        $list.Add($ru)
        Set-WinUserLanguageList $list -Force
        $result.language = 'added'
    }
} catch { $result.language = 'failed: ' + $_.Exception.Message }

if (-not (Test-OcrRussian)) {
    # Без адміністратора: просимо Windows доставити компоненти мов зі списку й чекаємо.
    try { & schtasks.exe /run /tn '\Microsoft\Windows\LanguageComponentsInstaller\Installation' 2>$null | Out-Null } catch { }
    $until = (Get-Date).AddSeconds($WaitSeconds)
    while (-not (Test-OcrRussian) -and (Get-Date) -lt $until) { Start-Sleep -Seconds 10 }
    if (Test-OcrRussian) { $result.capability = 'installed_by_windows' }
}
if (-not (Test-OcrRussian) -and $NoElevate) { $result.capability = 'needs_admin' }
elseif (-not (Test-OcrRussian)) {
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
