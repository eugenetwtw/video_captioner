import Foundation
import AVFoundation
import CoreMedia
import NaturalLanguage
import Speech
import Translation
import FoundationModels

// MARK: - JSON Models

struct ErrorPayload: Encodable {
    let error: String
    let code: String
}

struct StatusPayload: Encodable {
    struct SpeechStatus: Encodable {
        let available: Bool
        let installedLocales: [String]
        let supportedLocales: [String]
    }
    struct TranslationStatus: Encodable {
        let available: Bool
        let supportedLanguages: [String]
    }
    struct FMStatus: Encodable {
        let available: Bool
        let reason: String?
        let contextSize: Int
        let variant: String?
    }
    let speech: SpeechStatus
    let translation: TranslationStatus
    let appleIntelligence: FMStatus
}

struct WordItem: Encodable {
    let word: String
    let start: Double
    let end: Double
}

struct SegmentItem: Encodable {
    let start: Double
    let end: Double
    let text: String
}

struct TranscribeOutput: Encodable {
    let language: String
    let locale: String
    let words: [WordItem]
    let segments: [SegmentItem]
}

struct TranslateInput: Decodable {
    let texts: [String]
}

struct TranslateOutput: Encodable {
    let sourceLanguage: String
    let targetLanguage: String
    let translations: [String]
}

struct LLMTranslateItem: Codable {
    let id: Int
    let text: String
}

struct LLMTranslateInput: Decodable {
    let items: [LLMTranslateItem]
}

struct LLMUsageOutput: Encodable {
    let prompt_tokens: Int
    let cached_tokens: Int
    let completion_tokens: Int
}

struct LLMTranslateOutput: Encodable {
    let translations: [LLMTranslateItem]
    let usage: LLMUsageOutput
    let contextSize: Int
}

// MARK: - Helpers

func writeJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(value) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }
}

func logStderr(_ message: String) {
    if let data = (message + "\n").data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

func fail(_ message: String, code: String = "ERROR") -> Never {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.withoutEscapingSlashes]
    if let data = try? encoder.encode(ErrorPayload(error: message, code: code)) {
        FileHandle.standardError.write(data)
        FileHandle.standardError.write(Data([0x0A]))
    } else {
        logStderr(message)
    }
    exit(1)
}

func parseArgs(_ args: [String]) -> (command: String, flags: [String: String]) {
    guard args.count >= 2 else {
        fail("Usage: apple-helper <status|transcribe|translate|llm-translate> [options]", code: "USAGE")
    }
    let command = args[1]
    var flags: [String: String] = [:]
    var i = 2
    while i < args.count {
        let arg = args[i]
        if arg.hasPrefix("--") {
            let key = String(arg.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[key] = args[i + 1]
                i += 2
            } else {
                flags[key] = "true"
                i += 1
            }
        } else {
            i += 1
        }
    }
    return (command, flags)
}

func readStdinData() -> Data {
    return FileHandle.standardInput.readDataToEndOfFile()
}

func mapSpeechLocaleIdentifier(_ code: String) -> String {
    switch code.lowercased() {
    case "ja", "ja-jp": return "ja-JP"
    case "en", "en-us": return "en-US"
    case "en-gb": return "en-GB"
    case "zh", "zh-tw", "zh-hant": return "zh-TW"
    case "zh-cn", "zh-hans": return "zh-CN"
    case "yue", "zh-hk": return "yue-CN"
    case "ko", "ko-kr": return "ko-KR"
    case "fr", "fr-fr": return "fr-FR"
    case "de", "de-de": return "de-DE"
    case "es", "es-es": return "es-ES"
    case "it", "it-it": return "it-IT"
    case "pt", "pt-br": return "pt-BR"
    case "ru", "ru-ru": return "ru-RU"
    case "ar": return "ar-SA"
    case "th": return "th-TH"
    case "vi": return "vi-VN"
    default: return code
    }
}

func mapTranslationLanguageIdentifier(_ code: String) -> String {
    switch code.lowercased() {
    case "zh-tw", "zh-hant", "zh-hant-tw": return "zh-Hant-TW"
    case "zh-cn", "zh-hans", "zh-hans-cn": return "zh-Hans-CN"
    case "zh": return "zh-Hans-CN"
    case "ja", "ja-jp": return "ja-JP"
    case "en", "en-us": return "en-US"
    case "ko", "ko-kr": return "ko-KR"
    case "fr", "fr-fr": return "fr-FR"
    case "de", "de-de": return "de-DE"
    case "es", "es-es": return "es-ES"
    case "it", "it-it": return "it-IT"
    case "pt", "pt-br": return "pt-BR"
    case "ru", "ru-ru": return "ru-RU"
    default: return code
    }
}

func detectSourceLanguage(from texts: [String]) -> String? {
    let sample = texts
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
        .prefix(40)
        .joined(separator: "\n")
    guard !sample.isEmpty else { return nil }
    let recognizer = NLLanguageRecognizer()
    recognizer.processString(sample)
    guard let lang = recognizer.dominantLanguage, lang != .undetermined else {
        return nil
    }
    switch lang {
    case .traditionalChinese: return "zh-Hant-TW"
    case .simplifiedChinese: return "zh-Hans-CN"
    case .japanese: return "ja-JP"
    case .english: return "en-US"
    case .korean: return "ko-KR"
    case .french: return "fr-FR"
    case .german: return "de-DE"
    case .spanish: return "es-ES"
    case .italian: return "it-IT"
    case .portuguese: return "pt-BR"
    case .russian: return "ru-RU"
    default: return lang.rawValue
    }
}

func shortLangCode(_ identifier: String) -> String {
    let lower = identifier.lowercased()
    if lower.hasPrefix("zh-hant") || lower.hasPrefix("zh-tw") || lower.hasPrefix("zh-hk") {
        return "zh"
    }
    if lower.hasPrefix("zh") { return "zh" }
    return String(lower.split(separator: "-").first ?? Substring(lower))
}

// MARK: - Subcommands

func runStatus() async {
    var speechStatus = StatusPayload.SpeechStatus(available: false, installedLocales: [], supportedLocales: [])
    if #available(macOS 26.0, *) {
        let avail = SpeechTranscriber.isAvailable
        let installed = await SpeechTranscriber.installedLocales.map { $0.identifier }.sorted()
        let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier }.sorted()
        speechStatus = StatusPayload.SpeechStatus(available: avail, installedLocales: installed, supportedLocales: supported)
    }

    var translationStatus = StatusPayload.TranslationStatus(available: false, supportedLanguages: [])
    if #available(macOS 26.0, *) {
        let langs = await LanguageAvailability().supportedLanguages.map { $0.minimalIdentifier }.sorted()
        translationStatus = StatusPayload.TranslationStatus(available: !langs.isEmpty, supportedLanguages: langs)
    }

    var fmStatus = StatusPayload.FMStatus(available: false, reason: "Requires macOS 26+", contextSize: 0, variant: nil)
    if #available(macOS 26.0, *) {
        let model = SystemLanguageModel(useCase: .general, guardrails: .permissiveContentTransformations)
        var variantName: String? = nil
        if #available(macOS 27.0, *) {
            variantName = model.variant.displayName
        }
        switch model.availability {
        case .available:
            fmStatus = StatusPayload.FMStatus(available: true, reason: nil, contextSize: model.contextSize, variant: variantName)
        case .unavailable(let reason):
            let reasonStr: String
            switch reason {
            case .deviceNotEligible: reasonStr = "deviceNotEligible"
            case .appleIntelligenceNotEnabled: reasonStr = "appleIntelligenceNotEnabled"
            case .modelNotReady: reasonStr = "modelNotReady"
            @unknown default: reasonStr = "unavailable"
            }
            fmStatus = StatusPayload.FMStatus(available: false, reason: reasonStr, contextSize: model.contextSize, variant: variantName)
        }
    }

    writeJSON(StatusPayload(
        speech: speechStatus,
        translation: translationStatus,
        appleIntelligence: fmStatus
    ))
}

func runTranscribe(flags: [String: String]) async {
    guard #available(macOS 26.0, *) else {
        fail("Apple SpeechAnalyzer 需要 macOS 26 以上版本", code: "UNSUPPORTED_OS")
    }
    guard let audioPath = flags["audio"], !audioPath.isEmpty else {
        fail("Missing --audio path", code: "USAGE")
    }
    let rawLang = (flags["lang"] ?? "auto").trimmingCharacters(in: .whitespacesAndNewlines)
    if rawLang.isEmpty || rawLang.lowercased() == "auto" {
        fail("Apple Speech 需要明確指定影片語言，請在「影片語言」選單中選擇語言（不支援自動偵測）", code: "LANG_REQUIRED")
    }

    guard SpeechTranscriber.isAvailable else {
        fail("此裝置不支援 Apple SpeechTranscriber", code: "UNAVAILABLE")
    }

    let mappedId = mapSpeechLocaleIdentifier(rawLang)
    let requestedLocale = Locale(identifier: mappedId)
    guard let resolvedLocale = await SpeechTranscriber.supportedLocale(equivalentTo: requestedLocale) else {
        let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier }.sorted().joined(separator: ", ")
        fail("Apple Speech 不支援語言 \(rawLang) (\(mappedId))。支援語言：\(supported)", code: "UNSUPPORTED_LOCALE")
    }

    // No .etiquetteReplacements (do not censor words), no .volatileResults (final only),
    // enable .audioTimeRange for word/run-level timestamps.
    let transcriber = SpeechTranscriber(
        locale: resolvedLocale,
        transcriptionOptions: [],
        reportingOptions: [],
        attributeOptions: [.audioTimeRange]
    )

    do {
        if let installRequest = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            logStderr("Downloading Apple Speech asset for \(resolvedLocale.identifier)...")
            try await installRequest.downloadAndInstall()
            logStderr("Apple Speech asset installed.")
        }
    } catch {
        fail("下載 Apple Speech 語音模型失敗（\(resolvedLocale.identifier)）：\(error.localizedDescription)", code: "ASSET_DOWNLOAD_FAILED")
    }

    let audioURL = URL(fileURLWithPath: audioPath)
    let audioFile: AVAudioFile
    do {
        audioFile = try AVAudioFile(forReading: audioURL)
    } catch {
        fail("無法讀取音訊檔 \(audioPath)：\(error.localizedDescription)", code: "AUDIO_OPEN_FAILED")
    }

    let analyzer = SpeechAnalyzer(modules: [transcriber])

    let collectTask = Task { () throws -> ([WordItem], [SegmentItem]) in
        var words: [WordItem] = []
        var segments: [SegmentItem] = []

        for try await result in transcriber.results {
            guard result.isFinal else { continue }
            let fullText = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
            if fullText.isEmpty { continue }

            let segStart = result.range.start.seconds
            let segEnd = (result.range.start + result.range.duration).seconds
            if segStart.isFinite && segEnd.isFinite && segEnd > segStart {
                segments.append(SegmentItem(start: segStart, end: segEnd, text: fullText))
            }

            for run in result.text.runs {
                guard let timeRange = run.audioTimeRange else { continue }
                let wStart = timeRange.start.seconds
                let wEnd = (timeRange.start + timeRange.duration).seconds
                guard wStart.isFinite && wEnd.isFinite && wEnd >= wStart else { continue }
                let piece = String(result.text[run.range].characters)
                if piece.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
                words.append(WordItem(word: piece, start: wStart, end: wEnd))
            }
        }
        return (words, segments)
    }

    do {
        if let lastSample = try await analyzer.analyzeSequence(from: audioFile) {
            try await analyzer.finalizeAndFinish(through: lastSample)
        } else {
            try await analyzer.finalizeAndFinishThroughEndOfInput()
        }
        let (words, segments) = try await collectTask.value
        writeJSON(TranscribeOutput(
            language: shortLangCode(rawLang),
            locale: resolvedLocale.identifier,
            words: words,
            segments: segments
        ))
    } catch {
        collectTask.cancel()
        fail("Apple Speech 聽寫失敗：\(error.localizedDescription)", code: "TRANSCRIBE_FAILED")
    }
}

func runTranslate(flags: [String: String]) async {
    guard #available(macOS 26.0, *) else {
        fail("Apple Translation CLI 模式需要 macOS 26 以上版本", code: "UNSUPPORTED_OS")
    }
    guard let rawTarget = flags["target"], !rawTarget.isEmpty else {
        fail("Missing --target language", code: "USAGE")
    }

    let inputData = readStdinData()
    let input: TranslateInput
    do {
        input = try JSONDecoder().decode(TranslateInput.self, from: inputData)
    } catch {
        fail("Invalid JSON input: \(error.localizedDescription)", code: "BAD_INPUT")
    }

    let targetId = mapTranslationLanguageIdentifier(rawTarget)
    let targetLang = Locale.Language(identifier: targetId)

    let rawSource = (flags["source"] ?? "auto").trimmingCharacters(in: .whitespacesAndNewlines)
    let sourceId: String
    if rawSource.isEmpty || rawSource.lowercased() == "auto" {
        guard let detected = detectSourceLanguage(from: input.texts) else {
            fail("無法自動偵測字幕來源語言，請確認字幕內容或指定來源語言", code: "DETECT_FAILED")
        }
        sourceId = detected
    } else {
        sourceId = mapTranslationLanguageIdentifier(rawSource)
    }
    let sourceLang = Locale.Language(identifier: sourceId)

    // Short-circuit if source and target are identical
    if sourceLang.minimalIdentifier.lowercased() == targetLang.minimalIdentifier.lowercased() {
        writeJSON(TranslateOutput(
            sourceLanguage: sourceLang.minimalIdentifier,
            targetLanguage: targetLang.minimalIdentifier,
            translations: input.texts
        ))
        return
    }

    let availability = LanguageAvailability()
    let status = await availability.status(from: sourceLang, to: targetLang)
    switch status {
    case .installed:
        break
    case .supported:
        fail("Apple Translation 語言包尚未下載（\(sourceId) → \(targetId)）。請至「系統設定 → 一般 → 語言與地區 → 翻譯語言」下載對應語言後重試。", code: "PACK_NOT_INSTALLED")
    case .unsupported:
        fail("Apple Translation 不支援此語言組合（\(sourceId) → \(targetId)）", code: "UNSUPPORTED_PAIR")
    @unknown default:
        fail("Apple Translation 語言狀態未知（\(sourceId) → \(targetId)）", code: "UNKNOWN_STATUS")
    }

    let session: TranslationSession
    if #available(macOS 26.4, *) {
        session = TranslationSession(installedSource: sourceLang, target: targetLang, preferredStrategy: .highFidelity)
    } else {
        session = TranslationSession(installedSource: sourceLang, target: targetLang)
    }

    var results = input.texts
    var pendingIndices: [Int] = []
    for (idx, text) in input.texts.enumerated() {
        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            pendingIndices.append(idx)
        }
    }

    let batchSize = 200
    var cursor = 0
    while cursor < pendingIndices.count {
        let end = min(cursor + batchSize, pendingIndices.count)
        let slice = Array(pendingIndices[cursor..<end])
        let requests = slice.map { idx in
            TranslationSession.Request(sourceText: input.texts[idx], clientIdentifier: String(idx))
        }
        do {
            let responses = try await session.translations(from: requests)
            for resp in responses {
                if let cid = resp.clientIdentifier, let idx = Int(cid), idx >= 0 && idx < results.count {
                    results[idx] = resp.targetText
                }
            }
        } catch {
            fail("Apple Translation 翻譯失敗：\(error.localizedDescription)", code: "TRANSLATE_FAILED")
        }
        cursor = end
    }

    writeJSON(TranslateOutput(
        sourceLanguage: sourceLang.minimalIdentifier,
        targetLanguage: targetLang.minimalIdentifier,
        translations: results
    ))
}

@available(macOS 26.0, *)
func describeFMError(_ error: Error) -> (message: String, code: String) {
    if #available(macOS 27.0, *), let lmErr = error as? LanguageModelError {
        switch lmErr {
        case .contextSizeExceeded(let info):
            return ("超過 Apple Intelligence 上下文上限（\(info.tokenCount)/\(info.contextSize) tokens）", "CONTEXT_EXCEEDED")
        case .guardrailViolation:
            return ("觸發 Apple Intelligence 內容安全審查（guardrail），無法翻譯此段字幕；請改用 Apple Translation 或雲端模型", "GUARDRAIL")
        case .refusal(let info):
            return ("Apple Intelligence 拒絕翻譯此段字幕（\(info.debugDescription)）；請改用 Apple Translation 或雲端模型", "GUARDRAIL")
        case .rateLimited:
            return ("已達 Apple Intelligence 使用配額上限，請稍後再試", "RATE_LIMITED")
        case .unsupportedLanguageOrLocale(let info):
            return ("Apple Intelligence 不支援此語言（\(info.languageCode.identifier)）", "UNSUPPORTED_LOCALE")
        case .timeout:
            return ("Apple Intelligence 回應逾時", "TIMEOUT")
        default:
            return ("Apple Intelligence 錯誤：\(lmErr.localizedDescription)", "FM_ERROR")
        }
    }
    let desc = error.localizedDescription
    if desc.localizedCaseInsensitiveContains("context") || desc.localizedCaseInsensitiveContains("token") {
        return ("超過 Apple Intelligence 上下文上限（\(desc)）", "CONTEXT_EXCEEDED")
    }
    if desc.localizedCaseInsensitiveContains("guardrail") || desc.localizedCaseInsensitiveContains("refus") || desc.localizedCaseInsensitiveContains("safety") {
        return ("觸發 Apple Intelligence 內容安全審查（guardrail），無法翻譯此段字幕；請改用 Apple Translation 或雲端模型", "GUARDRAIL")
    }
    return ("Apple Intelligence 錯誤：\(desc)", "FM_ERROR")
}

func parseNumberedTranslations(_ raw: String, expectedIds: [Int]) -> [Int: String] {
    var map: [Int: String] = [:]
    let lines = raw.components(separatedBy: .newlines)
    var currentId: Int? = nil

    for rawLine in lines {
        let line = rawLine.trimmingCharacters(in: .whitespaces)
        if line.isEmpty { continue }
        // Match "[123] text" or "123: text" or "123. text"
        if let match = line.range(of: #"^\[?(\d+)\]?[\s:.\-–—]+(.*)$"#, options: .regularExpression) {
            let matched = String(line[match])
            if let numRange = matched.range(of: #"\d+"#, options: .regularExpression),
               let id = Int(matched[numRange]) {
                let afterNum = matched[numRange.upperBound...]
                let cleaned = afterNum.replacingOccurrences(of: #"^\]?[\s:.\-–—]+"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
                if expectedIds.contains(id) {
                    map[id] = cleaned
                    currentId = id
                    continue
                }
            }
        }
        if let cid = currentId, let prev = map[cid] {
            map[cid] = prev + "\n" + line
        }
    }
    return map
}

@available(macOS 26.0, *)
func translateBatchWithSession<M: LanguageModel>(
    model: M,
    items: [LLMTranslateItem],
    targetName: String,
    instructions: String
) async throws -> ([LLMTranslateItem], Int, Int, Int) {
    let promptLines = items.map { "[\($0.id)] \($0.text.replacingOccurrences(of: "\n", with: " "))" }.joined(separator: "\n")
    let prompt = "Translate every numbered subtitle line below into \(targetName). Keep the exact [number] prefix for every line. Output ONLY the translated numbered lines:\n\n\(promptLines)"

    let session: LanguageModelSession
    if #available(macOS 27.0, *) {
        session = LanguageModelSession(model: model, instructions: instructions)
    } else if let sysModel = model as? SystemLanguageModel {
        session = LanguageModelSession(model: sysModel, instructions: instructions)
    } else {
        throw NSError(domain: "AppleHelper", code: 1, userInfo: [NSLocalizedDescriptionKey: "Unsupported OS for this model"])
    }

    let options = GenerationOptions(temperature: 0.1)
    let response = try await session.respond(to: prompt, options: options)
    var inTok = 0
    var cachedTok = 0
    var outTok = 0
    if #available(macOS 27.0, *) {
        inTok = response.usage.input.totalTokenCount
        cachedTok = response.usage.input.cachedTokenCount
        outTok = response.usage.output.totalTokenCount
    }

    let expectedIds = items.map { $0.id }
    let parsed = parseNumberedTranslations(response.content, expectedIds: expectedIds)

    // If all expected IDs parsed cleanly, return them in order
    if parsed.count == items.count {
        let out = items.map { LLMTranslateItem(id: $0.id, text: parsed[$0.id] ?? $0.text) }
        return (out, inTok, cachedTok, outTok)
    }

    // Fallback: if single item and model omitted prefix, accept stripped text directly
    if items.count == 1 {
        let cleaned = response.content
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"^\[?\d+\]?[\s:.\-–—]+"#, with: "", options: .regularExpression)
        if !cleaned.isEmpty {
            return ([LLMTranslateItem(id: items[0].id, text: cleaned)], inTok, cachedTok, outTok)
        }
    }

    // Fallback: if line count matches exactly, align positionally
    let nonEmptyLines = response.content
        .components(separatedBy: .newlines)
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
    if nonEmptyLines.count == items.count {
        let out = zip(items, nonEmptyLines).map { item, line in
            let cleaned = line.replacingOccurrences(of: #"^\[?\d+\]?[\s:.\-–—]+"#, with: "", options: .regularExpression)
            return LLMTranslateItem(id: item.id, text: cleaned.isEmpty ? item.text : cleaned)
        }
        return (out, inTok, cachedTok, outTok)
    }

    // Partial match: fill missing items recursively if > 1 item
    if items.count > 1 {
        let missing = items.filter { parsed[$0.id] == nil }
        if !missing.isEmpty && missing.count < items.count {
            let (retried, rIn, rCached, rOut) = try await translateBatchRecursive(
                model: model, items: missing, targetName: targetName, instructions: instructions
            )
            var merged = parsed
            for r in retried { merged[r.id] = r.text }
            let out = items.map { LLMTranslateItem(id: $0.id, text: merged[$0.id] ?? $0.text) }
            return (out, inTok + rIn, cachedTok + rCached, outTok + rOut)
        }
    }

    // Otherwise split in half and retry
    if items.count > 1 {
        let mid = items.count / 2
        let (left, lIn, lCached, lOut) = try await translateBatchRecursive(
            model: model, items: Array(items[..<mid]), targetName: targetName, instructions: instructions
        )
        let (right, rIn, rCached, rOut) = try await translateBatchRecursive(
            model: model, items: Array(items[mid...]), targetName: targetName, instructions: instructions
        )
        return (left + right, inTok + lIn + rIn, cachedTok + lCached + rCached, outTok + lOut + rOut)
    }

    return (items, inTok, cachedTok, outTok)
}

@available(macOS 26.0, *)
func translateBatchRecursive<M: LanguageModel>(
    model: M,
    items: [LLMTranslateItem],
    targetName: String,
    instructions: String
) async throws -> ([LLMTranslateItem], Int, Int, Int) {
    do {
        return try await translateBatchWithSession(
            model: model, items: items, targetName: targetName, instructions: instructions
        )
    } catch {
        let (_, code) = describeFMError(error)
        if code == "CONTEXT_EXCEEDED" && items.count > 1 {
            let mid = items.count / 2
            let (left, lIn, lCached, lOut) = try await translateBatchRecursive(
                model: model, items: Array(items[..<mid]), targetName: targetName, instructions: instructions
            )
            let (right, rIn, rCached, rOut) = try await translateBatchRecursive(
                model: model, items: Array(items[mid...]), targetName: targetName, instructions: instructions
            )
            return (left + right, lIn + rIn, lCached + rCached, lOut + rOut)
        }
        throw error
    }
}

func runLLMTranslate(flags: [String: String]) async {
    guard #available(macOS 26.0, *) else {
        fail("Apple Intelligence FoundationModels 需要 macOS 26 以上版本", code: "UNSUPPORTED_OS")
    }
    guard let targetName = flags["target"], !targetName.isEmpty else {
        fail("Missing --target language name", code: "USAGE")
    }

    let inputData = readStdinData()
    let input: LLMTranslateInput
    do {
        input = try JSONDecoder().decode(LLMTranslateInput.self, from: inputData)
    } catch {
        fail("Invalid JSON input: \(error.localizedDescription)", code: "BAD_INPUT")
    }

    if input.items.isEmpty {
        writeJSON(LLMTranslateOutput(
            translations: [],
            usage: LLMUsageOutput(prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0),
            contextSize: 4096
        ))
        return
    }

    let instructions = "You are a professional subtitle translator. Translate every numbered line accurately and naturally into \(targetName). Rules: 1) Preserve every [number] prefix exactly. 2) Translate all text into \(targetName); do not leave source language untranslated. 3) Output ONLY the translated numbered lines with no explanations or markdown."

    let model = SystemLanguageModel(useCase: .general, guardrails: .permissiveContentTransformations)
    switch model.availability {
    case .available: break
    case .unavailable(let reason):
        let hint: String
        switch reason {
        case .appleIntelligenceNotEnabled:
            hint = "請至「系統設定 → Apple Intelligence 與 Siri」開啟 Apple Intelligence"
        case .modelNotReady:
            hint = "Apple Intelligence 本機模型尚未就緒（可能仍在下載中）"
        case .deviceNotEligible:
            hint = "此裝置不支援 Apple Intelligence"
        @unknown default:
            hint = "Apple Intelligence 目前無法使用"
        }
        fail(hint, code: "UNAVAILABLE")
    }
    do {
        let (translated, inTok, cachedTok, outTok) = try await translateBatchRecursive(
            model: model, items: input.items, targetName: targetName, instructions: instructions
        )
        writeJSON(LLMTranslateOutput(
            translations: translated,
            usage: LLMUsageOutput(prompt_tokens: inTok, cached_tokens: cachedTok, completion_tokens: outTok),
            contextSize: model.contextSize
        ))
    } catch {
        let (msg, code) = describeFMError(error)
        fail(msg, code: code)
    }
}

@main
struct AppleHelper {
    static func main() async {
        let (command, flags) = parseArgs(CommandLine.arguments)
        switch command {
        case "status":
            await runStatus()
        case "transcribe":
            await runTranscribe(flags: flags)
        case "translate":
            await runTranslate(flags: flags)
        case "llm-translate":
            await runLLMTranslate(flags: flags)
        default:
            fail("Unknown command: \(command)", code: "USAGE")
        }
    }
}
