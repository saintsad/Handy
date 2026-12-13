//! Reads currently highlighted/selected text from the active application so
//! post-processing shortcuts can rewrite existing text in-place when there is
//! a selection, without touching the user's clipboard when nothing is selected.

#[cfg(target_os = "macos")]
mod macos {
    use log::debug;
    use std::ffi::c_void;

    type CfAllocatorRef = *const c_void;
    type CfTypeRef = *const c_void;
    type CfStringRef = *const c_void;
    type AxUiElementRef = *const c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_AX_ERROR_SUCCESS: i32 = 0;
    const AX_MESSAGING_TIMEOUT_SECS: f32 = 0.15;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXUIElementCreateSystemWide() -> AxUiElementRef;
        fn AXUIElementCopyAttributeValue(
            element: AxUiElementRef,
            attribute: CfStringRef,
            value: *mut CfTypeRef,
        ) -> i32;
        fn AXUIElementSetAttributeValue(
            element: AxUiElementRef,
            attribute: CfStringRef,
            value: CfTypeRef,
        ) -> i32;
        fn AXUIElementSetMessagingTimeout(element: AxUiElementRef, timeout_in_seconds: f32) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFAllocatorDefault: CfAllocatorRef;
        static kCFBooleanTrue: CfTypeRef;
        fn CFRelease(cf: CfTypeRef);
        fn CFGetTypeID(cf: CfTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFStringCreateWithBytes(
            alloc: CfAllocatorRef,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> CfStringRef;
        fn CFStringGetLength(the_string: CfStringRef) -> isize;
        fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            the_string: CfStringRef,
            buffer: *mut u8,
            buffer_size: isize,
            encoding: u32,
        ) -> u8;
    }

    struct CfOwned(CfTypeRef);

    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `CfOwned` wraps retained CF objects from Create/Copy functions.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn make_cf_string(s: &str) -> Option<CfOwned> {
        let ptr = unsafe {
            CFStringCreateWithBytes(
                kCFAllocatorDefault,
                s.as_ptr(),
                s.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
                0,
            )
        };
        if ptr.is_null() {
            None
        } else {
            Some(CfOwned(ptr))
        }
    }

    fn cf_string_to_rust(cf_str: CfStringRef) -> Option<String> {
        if cf_str.is_null() {
            return None;
        }
        unsafe {
            if CFGetTypeID(cf_str) != CFStringGetTypeID() {
                return None;
            }
            let utf16_len = CFStringGetLength(cf_str);
            if utf16_len <= 0 {
                return Some(String::new());
            }
            let max_bytes = CFStringGetMaximumSizeForEncoding(utf16_len, K_CF_STRING_ENCODING_UTF8);
            if max_bytes <= 0 {
                return None;
            }
            let mut buf = vec![0u8; (max_bytes as usize) + 1];
            let ok = CFStringGetCString(
                cf_str,
                buf.as_mut_ptr(),
                buf.len() as isize,
                K_CF_STRING_ENCODING_UTF8,
            );
            if ok == 0 {
                return None;
            }
            let nul_pos = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            String::from_utf8(buf[..nul_pos].to_vec()).ok()
        }
    }

    fn copy_ax_attr(element: AxUiElementRef, attr_name: &str) -> Result<CfOwned, i32> {
        let attr = make_cf_string(attr_name).ok_or(-1)?;
        let mut out: CfTypeRef = std::ptr::null();
        let err = unsafe { AXUIElementCopyAttributeValue(element, attr.0, &mut out) };
        if err == K_AX_ERROR_SUCCESS && !out.is_null() {
            Ok(CfOwned(out))
        } else {
            if !out.is_null() {
                unsafe { CFRelease(out) };
            }
            Err(err)
        }
    }

    fn try_enable_manual_accessibility(system_wide: AxUiElementRef) -> bool {
        let Ok(app_elem) = copy_ax_attr(system_wide, "AXFocusedApplication") else {
            return false;
        };
        let Some(manual_attr) = make_cf_string("AXManualAccessibility") else {
            return false;
        };
        unsafe {
            let _ = AXUIElementSetMessagingTimeout(app_elem.0, AX_MESSAGING_TIMEOUT_SECS);
            let err = AXUIElementSetAttributeValue(app_elem.0, manual_attr.0, kCFBooleanTrue);
            err == K_AX_ERROR_SUCCESS
        }
    }

    pub fn get_selected_text() -> Option<String> {
        let sys_ptr = unsafe { AXUIElementCreateSystemWide() };
        if sys_ptr.is_null() {
            return None;
        }
        let system_wide = CfOwned(sys_ptr);
        unsafe {
            let _ = AXUIElementSetMessagingTimeout(system_wide.0, AX_MESSAGING_TIMEOUT_SECS);
        }

        let focused = match copy_ax_attr(system_wide.0, "AXFocusedUIElement") {
            Ok(elem) => elem,
            Err(err) => {
                debug!(
                    "AXFocusedUIElement failed (err={}); trying AXManualAccessibility",
                    err
                );
                if !try_enable_manual_accessibility(system_wide.0) {
                    return None;
                }
                match copy_ax_attr(system_wide.0, "AXFocusedUIElement") {
                    Ok(elem) => elem,
                    Err(_) => return None,
                }
            }
        };

        unsafe {
            let _ = AXUIElementSetMessagingTimeout(focused.0, AX_MESSAGING_TIMEOUT_SECS);
        }

        match copy_ax_attr(focused.0, "AXSelectedText") {
            Ok(val) => cf_string_to_rust(val.0).filter(|s| !s.trim().is_empty()),
            Err(err) => {
                debug!("AXSelectedText unavailable (err={})", err);
                // Some Electron/Chromium apps expose AXFocusedUIElement on the window
                // before AXManualAccessibility is enabled on the app.
                if try_enable_manual_accessibility(system_wide.0) {
                    if let Ok(focused_retry) = copy_ax_attr(system_wide.0, "AXFocusedUIElement") {
                        unsafe {
                            let _ = AXUIElementSetMessagingTimeout(
                                focused_retry.0,
                                AX_MESSAGING_TIMEOUT_SECS,
                            );
                        }
                        if let Ok(val) = copy_ax_attr(focused_retry.0, "AXSelectedText") {
                            return cf_string_to_rust(val.0).filter(|s| !s.trim().is_empty());
                        }
                    }
                }
                None
            }
        }
    }
}

/// Returns the non-empty text currently selected in the focused application, if
/// the OS accessibility layer exposes it; returns `None` when nothing is
/// selected or selection reading is unsupported.
pub fn get_selected_text() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        normalize_selected_text(macos::get_selected_text())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn normalize_selected_text(raw: Option<String>) -> Option<String> {
    raw.filter(|s| !s.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::normalize_selected_text;

    #[test]
    fn empty_or_whitespace_selection_returns_none() {
        assert_eq!(normalize_selected_text(None), None);
        assert_eq!(normalize_selected_text(Some(String::new())), None);
        assert_eq!(normalize_selected_text(Some("   \n\t ".to_string())), None);
        assert_eq!(
            normalize_selected_text(Some("  hello world  ".to_string())),
            Some("  hello world  ".to_string())
        );
    }
}
