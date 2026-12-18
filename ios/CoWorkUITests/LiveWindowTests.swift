import XCTest

@MainActor
final class LiveWindowTests: XCTestCase {
    func testMacWindowAndPhone() throws {
        let path = ProcessInfo.processInfo.environment["COWORK_TEST_FILE"]
        try XCTSkipUnless(path != nil, "需要本机回环地址上的独立 Mac 测试邀请")
        continueAfterFailure = false
        let url = URL(fileURLWithPath: try XCTUnwrap(path))
        let link = try String(contentsOf: url, encoding: .utf8)
        guard link.hasPrefix("cowork://pair/127.0.0.1/") else {
            XCTFail("测试只使用本机地址")
            return
        }
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        XCTAssertTrue(app.buttons["manualPair"].waitForExistence(timeout: 10))
        app.buttons["manualPair"].tap()
        let field = app.secureTextFields["pairLink"]
        field.tap()
        field.typeText(link)
        app.buttons["prepare"].tap()
        let code = app.staticTexts["pairCode"]
        XCTAssertTrue(code.waitForExistence(timeout: 4))
        try code.label.write(to: url.appendingPathExtension("code"), atomically: true, encoding: .utf8)
        app.buttons["pairRequest"].tap()
        let projects = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'project.'"))
        XCTAssertTrue(projects.firstMatch.waitForExistence(timeout: 16))
        XCTAssertEqual(projects.count, 1)
        projects.firstMatch.tap()
        let threads = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'thread.'"))
        XCTAssertTrue(threads.firstMatch.waitForExistence(timeout: 6))
        XCTAssertFalse(app.buttons["create"].exists)
        threads.firstMatch.tap()
        XCTAssertTrue(app.staticTexts["history.reply"].firstMatch.waitForExistence(timeout: 18))
        XCTAssertFalse(app.buttons["send"].exists)
        app.terminate()
        app.launch()
        XCTAssertTrue(projects.firstMatch.waitForExistence(timeout: 16))
        XCTAssertEqual(projects.count, 1)
        app.buttons["myMac"].tap()
        app.buttons["unpairMac"].tap()
        app.buttons["删除设备密钥和本机会话缓存"].tap()
        XCTAssertTrue(app.buttons["manualPair"].waitForExistence(timeout: 14))
    }
}
