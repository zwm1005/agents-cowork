import XCTest

@MainActor
final class CoWorkUITests: XCTestCase {
    private func launch() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        XCTAssertTrue(app.buttons["projects"].waitForExistence(timeout: 12))
        return app
    }

    private func tap(_ id: String, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let button = app.buttons[id]
        XCTAssertTrue(button.waitForExistence(timeout: 4), "缺少按钮 \(id)", file: file, line: line)
        button.tap()
    }

    private func capture(_ title: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = title
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testReviewAndAnswer() {
        let app = launch()
        capture("01-会话")
        tap("changes.1", in: app)
        XCTAssertTrue(app.buttons["file.OrderQueryTest.java"].waitForExistence(timeout: 3))
        capture("02-代码变更")
        tap("file.OrderQueryTest.java", in: app)
        tap("handleQuestion", in: app)
        tap("option.1", in: app)
        tap("reviewAnswer", in: app)
        XCTAssertTrue(app.staticTexts["重试 2 次，间隔 1 秒"].waitForExistence(timeout: 4))
        capture("03-确认回答")
        tap("confirmAnswer", in: app)
        XCTAssertTrue(app.buttons["changes.2"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["reviewAnswer"].exists)
        capture("04-回答后")
        tap("changes.2", in: app)
        XCTAssertTrue(app.buttons["turn.2"].isSelected)
        XCTAssertFalse(app.buttons["file.OrderQueryTest.java"].exists)
        tap("turn.1", in: app)
        XCTAssertTrue(app.buttons["file.OrderQueryTest.java"].exists)
    }

    func testNavigationAndNewThread() {
        let app = launch()
        tap("projects", in: app)
        XCTAssertTrue(app.buttons["project.orders"].waitForExistence(timeout: 4))
        capture("05-工作区")
        tap("project.orders", in: app)
        XCTAssertTrue(app.buttons["thread.refund"].waitForExistence(timeout: 4))
        capture("06-会话列表")
        tap("allProjects", in: app)
        let search = app.textFields["search"]
        search.tap()
        search.typeText("codex")
        XCTAssertTrue(app.buttons["project.cowork"].exists)
        XCTAssertFalse(app.buttons["project.orders"].exists)
        tap("project.cowork", in: app)
        tap("create", in: app)
        let field = app.textFields["draft"]
        XCTAssertTrue(field.waitForExistence(timeout: 4))
        field.tap()
        field.typeText("review local changes")
        tap("send", in: app)
        XCTAssertTrue(app.staticTexts["模拟 Mac 已收到这条消息，未调用 Codex 或修改文件。"].waitForExistence(timeout: 4))
        tap("conversations", in: app)
        tap("thread.relay", in: app)
        XCTAssertTrue(app.staticTexts["电脑执行中 · 仅可查看，请回电脑处理"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["send"].isEnabled)
    }

    func testPairingAndIsolation() {
        let app = launch()
        tap("devices", in: app)
        tap("offline", in: app)
        tap("close", in: app)
        XCTAssertTrue(app.staticTexts["电脑离线 · 草稿保留在本次演示中"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["reviewAnswer"].isEnabled)
        tap("devices", in: app)
        tap("offline", in: app)
        tap("pair", in: app)
        tap("acceptPair", in: app)
        XCTAssertTrue(app.staticTexts["整理发布清单"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["new"].isEnabled)
        tap("projects", in: app)
        XCTAssertTrue(app.buttons["project.mine"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["project.orders"].exists)
    }

    func testCustomAnswer() {
        let app = launch()
        tap("tab.待回答", in: app)
        tap("option.-1", in: app)
        let field = app.textFields["custom"]
        XCTAssertTrue(field.waitForExistence(timeout: 4))
        XCTAssertFalse(app.buttons["reviewAnswer"].isEnabled)
        field.tap()
        field.typeText("keep current policy")
        tap("reviewAnswer", in: app)
        tap("confirmAnswer", in: app)
        XCTAssertTrue(app.staticTexts["已记录补充要求。自定义内容不会触发模拟代码修改。"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["changes.2"].exists)
    }
}
