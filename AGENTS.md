# back

Khung NestJS 11 dùng chung: CRUD, phân quyền, audit và Excel nằm ở tầng base, module nghiệp vụ chỉ khai báo phần khác biệt. Giao diện đi kèm là `../base-fe`.

File này chỉ ghi những điều `tsc` và ESLint không bắt được. Quy ước cú pháp, ranh giới tầng và giới hạn độ phức tạp nằm trong `eslint.config.mjs`.

## Lệnh

- Kiểm tra: `npm run lint` và `npm run build`.
- Migration: `npm run db:migration:create`, `db:migration:up`, `db:migration:down`. Thêm `MIKRO_ORM_CLI_CONTEXT=logs` ở đầu lệnh cho database `logs`.
- Repo chủ động không có test: `npm test` báo đạt với 0 test, không phải bằng chứng. Chỉ thêm file `*.spec.ts` khi được yêu cầu; cần thử hành vi thì viết script tạm ngoài repo.

## Thêm hoặc sửa module

- Mẫu chuẩn là `src/modules/users`. Tên phương thức, kiểu trả về và route: `docs/base-v2.md`.
- `@Field` trên entity là nguồn duy nhất cho schema, validator và allowlist truy vấn. DTO sinh từ entity bằng `PickDto`, `PartialDto`, `OmitConditionDto`; trường thật sự ngoài entity mới khai tay.
- Chỉ tạo repository riêng khi có truy vấn riêng, còn lại dùng `RepositoryProvider(Entity)`. Mặc định là SQL thuần, context MongoDB dùng MikroORM; muốn ép thì truyền `{ driver: 'orm' }`. Biến `DB_REPO_DRIVER` không đổi lựa chọn này.
- Ghi đè logic cập nhật thì xử lý đủ `updateById`, `updateOne` và `updateMany`: base không gọi chéo giữa ba hàm. Xem `updateArgs` trong `user.service.ts`.
- Điều kiện quyền đi vào `ctx.scope` qua `withScope`, không đọc bản ghi ra kiểm tra rồi mới ghi.
- Mã lỗi mới của `AppError` phải có trong cả `src/common/i18n/vi/error-message.json` và `en/error-message.json`.

## Ràng buộc ẩn

- **Quyền của route:** route tự viết phải có `@Public()`, `@Authorize(...)` hoặc `@Authenticated()`, thiếu thì `RoutePolicyScanner` làm app dừng lúc khởi động. Route sinh tự động mà không khai `access` thì chỉ ADMIN gọi được.
- **Thứ tự phương thức trong `base.controller.ts`:** các route `many`, `one`, `bulk` phải đứng trước route `:id` cùng HTTP method, nếu không sẽ bị `:id` nuốt.
- **`mikro/` đọc từ `dist/`:** `mikro-orm.config.js` và `seeds/auth.seed.js` `require` thẳng `config/database`, `common/constants`, `infra/repositories/mikro-orm/orm.module` và `modules/users/entities/user.entity`. Đổi chỗ hoặc đổi tên export ở đó thì sửa cả `mikro/`; lint và build vẫn xanh khi hỏng.
- **Vị trí entity:** migration chỉ thấy `src/modules/<module>/entities/*.entity.ts`.
- **Hai database:** entity có `context: 'logs'` thì migration nằm ở `mikro/migrations/logs`, còn lại ở `mikro/migrations/main`.
- **Unique cùng xóa mềm:** `users.email` và `settings.key` dùng unique toàn bảng có chủ đích. Email đã xóa vẫn bị giữ chỗ; `settings` ghi bằng `upsertMany` theo `key` và tự khôi phục dòng đã xóa. Không đổi sang unique một phần.

## Hợp đồng với `base-fe`

Giao diện chép tay các giá trị dưới đây, đổi ở đây thì sửa cả bên đó:

- Route mới hoặc HTTP method mới: `ALLOWED_RESOURCES` trong `../base-fe/src/app/api/[...path]/route.ts`.
- `FILTER_OPS`, `PageResult`, dạng body lỗi: `../base-fe/src/types/api.ts`.
- Giới hạn độ dài và regex avatar của user: `users.constants.ts` và `users.schema.ts` trong `../base-fe/src/modules/users`.
- `DEFAULT_MAX_LIMIT` (100): `../base-fe/src/modules/users/hooks/use-user-list.ts`.
- Mã lỗi giao diện xử lý riêng: `EMAIL_TAKEN`, `QUERY_OPERATOR_NOT_ALLOWED`, `QUERY_SORT_NOT_ALLOWED`.

`ValidationPipe` từ chối trường lạ, nên xóa hoặc đổi tên trường trong DTO sẽ làm giao diện cũ nhận lỗi 400.
