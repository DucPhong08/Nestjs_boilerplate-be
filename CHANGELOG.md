# Changelog

## [2.0.0] — Base v2 Clean Architecture & Vocabulary Unification

### Breaking Changes (Thay đổi hợp đồng API & nội bộ)

1. **Chuẩn hoá bảng từ vựng QLĐT đồng bộ mọi tầng (`Repository` / `Service` / `Controller` / `RouteName`):**
   - `GET /<path>/page` chuyển về chuẩn REST `GET /<path>` (`getPage`).
   - Đổi tên phương thức đọc danh sách mảng từ `many`/`list` thành `getMany` (`GET /<path>/many`).
   - Đổi tên các thao tác lô trong `RouteName` và `Service` từ `bulkUpdate` / `bulkDelete` thành `updateMany` (`PUT /<path>/bulk`) và `deleteMany` (`DELETE /<path>/bulk`).
   - Cú pháp query lọc hỗ trợ đồng thời cả `?filter[field]=val` / `?filter[field][op]=val` lẫn `?condition={"field":"val"}` (kiểu QLĐT) qua cùng một bộ lọc allowlist (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `between`, `null`), `?sort=-createdAt,email`, `?q=...`. Trường ngoài `query.filterable` hoặc `query.sortable` bị từ chối với `400` (`QUERY_FIELD_NOT_ALLOWED` / `QUERY_SORT_NOT_ALLOWED` / `QUERY_OPERATOR_NOT_ALLOWED`).
2. **Một quy tắc `404 RECORD_NOT_FOUND` duy nhất từ tầng ORM/Repository:**
   - Khi không tìm thấy bản ghi, `GET /<path>/:id`, `PUT /<path>/:id`, `DELETE /<path>/:id` và `GET /settings/key/:key` đồng nhất trả `404 RECORD_NOT_FOUND` (thay vì `200 null` hoặc `400`).
3. **Bảo mật Deny-by-Default & Allowlist DTO:**
   - Gỡ bỏ cơ chế fallback `SYSTEM_USER` khi không có JWT; mọi route bắt buộc khai báo `@Authorize(...)` hoặc `@Public()` (kiểm tra tự động lúc khởi động bởi `RoutePolicyScanner`).
   - `CreateUserDto` loại bỏ các trường nhạy cảm (`role`, `isActive`, `failedLoginAttempts`) để chặn Mass Assignment.
   - Ẩn bản ghi xoá mềm đối với role không có quyền `restore` ngay cả khi client gửi `?withDeleted=true` hay `?softDelete=true`.
4. **Hợp đồng dòng Import chuyển sang Discriminated Union (`ImportRow<C>`):**
   - Nhánh `VALID` / `EXISTS_WILL_UPDATE` / `EXISTS_WILL_SKIP` mang `data: C`; nhánh `INVALID` / `DUPLICATE_IN_FILE` mang `errors: RowIssue[]` (xoá bỏ kiểu cờ boolean rời rạc và `PaginatedResponseDto` trùng lặp).
5. **Tổ chức mã nguồn & quy tắc ESLint `'error'`:**
   - Xoá toàn bộ `src/infra/crud` và cấm barrel `export * from ...` (`index.ts`).
   - Tách biệt 4 gói hạ tầng độc lập: `src/infra/repositories`, `src/infra/base`, `src/infra/excel`, `src/infra/exchange`.
   - Xoá toàn bộ `export enum`, chuyển sang hằng `as const` + suy luận union type; hợp nhất `SettingKey` vào bảng duy nhất `SETTING_SCHEMA` (xoá `DATE_VALUE` không có mapping).
   - Giữ cấu trúc thư mục phân lớp chuẩn NestJS (`controllers/`, `services/`, `dto/`, `entities/`, `constants/`) trong từng module `src/modules/<feature>/` và gom toàn bộ test về `test/unit/` + `test/e2e/`.
