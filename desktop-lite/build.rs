fn main() {
    #[cfg(windows)]
    {
        let icon_path = "../desktop/icon.ico";
        println!("cargo:rerun-if-changed={icon_path}");
        if std::path::Path::new(icon_path).is_file() {
            let mut res = winresource::WindowsResource::new();
            res.set_icon_with_id(icon_path, "1");
            res.set("ProductName", "Embedded Vault");
            res.set("FileDescription", "Embedded Vault Desktop");
            if let Err(err) = res.compile() {
                panic!("failed to compile Windows icon resource: {err}");
            }
        }
    }
}
