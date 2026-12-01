# Постійний процес-помічник для Viber Desktop (3.24.13): один PowerShell на весь час роботи runner замість нового процесу на кожен крок.
# Запуск PowerShell коштує ≈ 1 с, а на один чат Viber припадають десятки кроків (стан, геометрія, OCR, кліки): це й робило відправку
# ≈ 40 с. Тут скрипти viber-uia.ps1, viber-vision.ps1 і viber-dialog.ps1 виконуються в цьому ж процесі (`&`), бібліотеки й типи лишаються
# завантаженими. Протокол — рядки JSON у stdin: {"id":N,"file":"…\\viber-uia.ps1","args":{"Command":"status",…}}; відповідь — те, що скрипт
# пише в stdout (останній рядок JSON), і рядок-роздільник із символом U+0001 та id. Лише файли з цієї ж теки.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$allowed = @('viber-uia.ps1', 'viber-vision.ps1', 'viber-dialog.ps1', 'viber-mute.ps1')
$marker = [string][char]1
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $id = 0
    try {
        $request = $line | ConvertFrom-Json
        $id = [int]$request.id
        $name = [IO.Path]::GetFileName([string]$request.file)
        if ($allowed -notcontains $name) { throw "недозволений файл $name" }
        $file = Join-Path $PSScriptRoot $name
        $params = @{}
        if ($request.args) { foreach ($property in $request.args.PSObject.Properties) { $params[$property.Name] = $property.Value } }
        & $file @params
    } catch {
        [Console]::Out.WriteLine((@{ ok = $false; reason = 'viber_desktop_helper_error'; detail = [string]$_.Exception.Message } | ConvertTo-Json -Compress))
    }
    # Знімки вікна (Bitmap) і елементи UIA звільняються збирачем сміття: у постійному процесі робимо це після кожного кроку.
    [GC]::Collect()
    [Console]::Out.WriteLine($marker + 'END ' + $id)
    [Console]::Out.Flush()
}
