// @Transform reads decorator metadata; Nest loads this in the app, a bare spec must.
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RefuseCompanyDto } from './refuse-company.dto';

/** What the global ValidationPipe does: turn the body into the DTO, then check it. */
async function parse(body: Record<string, unknown>) {
  const dto = plainToInstance(RefuseCompanyDto, body);
  const errors = await validate(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { dto: dto, failedFields: errors.map((error) => error.property) };
}

describe('RefuseCompanyDto (the 반려 사유 is optional)', () => {
  it('no body at all: a refusal without a message', async () => {
    const { dto, failedFields } = await parse({});

    expect(failedFields).toEqual([]);
    expect(dto.reason).toBeUndefined();
  });

  it('the message is trimmed', async () => {
    const { dto, failedFields } = await parse({
      reason: '  사업자등록번호가 다릅니다.  ',
    });

    expect(failedFields).toEqual([]);
    expect(dto.reason).toBe('사업자등록번호가 다릅니다.');
  });

  it('only spaces counts as no message', async () => {
    const { dto, failedFields } = await parse({ reason: '   ' });

    expect(failedFields).toEqual([]);
    expect(dto.reason).toBeUndefined();
  });

  it('500 characters is the most', async () => {
    await expect(parse({ reason: '가'.repeat(500) })).resolves.toMatchObject({
      failedFields: [],
    });
    await expect(parse({ reason: '가'.repeat(501) })).resolves.toMatchObject({
      failedFields: ['reason'],
    });
  });

  it('a message that is not text is refused', async () => {
    const { failedFields } = await parse({ reason: 123 });

    expect(failedFields).toEqual(['reason']);
  });
});
