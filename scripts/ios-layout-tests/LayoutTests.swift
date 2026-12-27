import XCTest

final class LayoutTests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "top.imsyy.splayer-next.ios")

    /// 每次冷启动，避免沿用上一项测试留下的弹窗或播放器状态
    override func setUp() {
        super.setUp()
        continueAfterFailure = false
        app.launch()
    }

    /// 直接捕获屏幕，避免横屏时应用截图再次按竖屏坐标裁剪
    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testIPadRotation() {
        XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 30))
        for (orientation, name) in [
            (UIDeviceOrientation.landscapeLeft, "ipad-landscape"),
            (UIDeviceOrientation.portrait, "ipad-portrait")
        ] {
            XCUIDevice.shared.orientation = orientation
            let landscape = orientation == .landscapeLeft
            let rotated = NSPredicate { [app] _, _ in
                let frame = app.webViews.firstMatch.frame
                return frame.width > 0 && (landscape ? frame.width > frame.height : frame.height > frame.width)
            }
            expectation(for: rotated, evaluatedWith: app)
            waitForExpectations(timeout: 15)
            capture(name)
            let openPlayer = app.buttons["Open test player"]
            XCTAssertTrue(openPlayer.waitForExistence(timeout: 30))
            openPlayer.tap()
            let closePlayer = app.buttons["Close test player"]
            XCTAssertTrue(closePlayer.waitForExistence(timeout: 15))
            capture(name + "-player")
            let volume = app.buttons["播放器音量"].firstMatch
            XCTAssertTrue(volume.waitForExistence(timeout: 10))
            volume.tap()
            let volumePanel = app.otherElements["splayer-system-volume"].firstMatch
            XCTAssertTrue(volumePanel.waitForExistence(timeout: 5))
            capture(name + "-volume")
            expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: volumePanel)
            waitForExpectations(timeout: 8)
            closePlayer.tap()
        }
    }

    func testFolderPicker() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let addFolder = app.buttons["Open test folder picker"]
        XCTAssertTrue(addFolder.waitForExistence(timeout: 30))
        addFolder.tap()
        let cancel = app.buttons.matching(NSPredicate(format: "label == 'Cancel' OR label == '取消'")).firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 15))
        capture("ios-folder-picker")
        cancel.tap()
        XCTAssertTrue(app.buttons["Folder picker closed"].waitForExistence(timeout: 10))
    }
}
