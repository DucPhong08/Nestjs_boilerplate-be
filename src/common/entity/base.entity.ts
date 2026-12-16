import { randomUUID } from 'node:crypto';
import { Field } from '@/infra/dto/field.decorator';

export interface BaseRecord {
  id: string;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

export abstract class BaseEntity implements BaseRecord {
  @Field({ primary: true, optional: true })
  id: string = randomUUID();

  @Field({ type: 'timestamptz', optional: true })
  createdAt: Date = new Date();

  @Field({ type: 'timestamptz', optional: true })
  updatedAt: Date = new Date();

  @Field({ type: 'timestamptz', nullable: true })
  deletedAt: Date | null = null;
}
